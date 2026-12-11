// M9-12: Settings > Customisation > Products in a real browser against a mocked API. One sample screen (light theme,
// left-to-right): AGENTS.md's testing budget, no per-theme or per-direction repeats. Synthetic products only.
// Not pinned: wording of messages, the order of columns.
import type { Page } from '@playwright/test';
import { expect, expectWrite, test } from './fixtures';
import { expectNoSeriousViolations, shot, themedPage } from './support/forms';
import { KEY, PAGE, product, productId, productWorld } from './support/products';
import { forbidden, mockApi } from './support/synthetic';

const rows = (page: Page) => page.getByRole('table').getByRole('row');
const rowOf = (page: Page, text: string) => rows(page).filter({ hasText: text });
const addButton = (page: Page) => page.getByRole('button', { name: 'Add product', exact: true }).first();
const sheet = (page: Page) => page.getByRole('dialog');

test.describe('Products', () => {
  test('lists active products first, then inactive ones, with SKU, price and status', async ({ page }) => {
    const w = productWorld([
      product(1, { name: 'Alpha cleaning', active: false }),
      product(2, { name: 'Beta whitening', sku: null, price_minor: 120050 }),
      product(3, { name: 'Gamma check-up', currency: 'INR' }),
    ]);
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await expect(page.getByRole('heading', { name: 'Products', level: 1 })).toBeVisible();
    await expect(rows(page)).toHaveCount(4); // header + 3
    await expect(rows(page).nth(1)).toContainText('Beta whitening');
    await expect(rows(page).nth(2)).toContainText('Gamma check-up');
    await expect(rows(page).nth(3)).toContainText('Alpha cleaning'); // inactive last, though first by name
    await expect(rowOf(page, 'Alpha cleaning')).toContainText('Inactive');
    await expect(rowOf(page, 'Beta whitening')).toContainText('No SKU');
    await expect(rowOf(page, 'Beta whitening')).toContainText('1,200.50');
    await shot(page, 'settings-products-list');
  });

  test('an empty catalogue says so and offers the first product', async ({ page }) => {
    await mockApi(page, productWorld().routes);
    await page.goto(PAGE);
    await expect(page.locator('[data-state="empty"]')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add product', exact: true })).toHaveCount(2); // header + empty state
    await shot(page, 'settings-products-empty');
  });

  test('adding a product sends exactly its name, SKU, price in minor units and currency; a used SKU is refused under the field', async ({ page }) => {
    const w = productWorld([product(1, { name: 'Existing', sku: 'TAKEN' })]);
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await addButton(page).click();
    await expect(sheet(page)).toBeVisible();
    await sheet(page).getByLabel('Name').fill('Whitening session');
    await sheet(page).getByLabel('SKU').fill('TAKEN');
    await sheet(page).getByLabel('Price').fill('1,200.50');
    await sheet(page).getByLabel('Currency').fill('aed');
    await expect(page.locator('[data-entering]')).toHaveCount(0); // the sheet has finished sliding in
    await shot(page, 'settings-products-add');
    await sheet(page).getByRole('button', { name: 'Add product', exact: true }).click();
    await expect(sheet(page).getByLabel('SKU')).toHaveAttribute('aria-invalid', 'true');
    await expect(sheet(page)).toContainText('Another product already uses this SKU');
    expect(w.products).toHaveLength(1);

    await sheet(page).getByLabel('SKU').fill('WHITE-01');
    await sheet(page).getByRole('button', { name: 'Add product', exact: true }).click();
    await expect(sheet(page)).toHaveCount(0);
    await expect(rowOf(page, 'Whitening session')).toContainText('WHITE-01');
    expect(w.collection.sent).toHaveLength(2);
    expectWrite(w.collection.sent[1], {
      method: 'POST',
      path: KEY,
      body: { name: 'Whitening session', price_minor: 120050, currency: 'AED', sku: 'WHITE-01' },
    });
  });

  test('a form with nothing valid sends nothing and shows what to fix', async ({ page }) => {
    const w = productWorld();
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await addButton(page).click();
    await sheet(page).getByRole('button', { name: 'Add product', exact: true }).click();
    await expect(sheet(page).getByLabel('Name')).toHaveAttribute('aria-invalid', 'true');
    await expect(sheet(page).getByLabel('Currency')).toHaveAttribute('aria-invalid', 'true');
    await expect(sheet(page).getByLabel('Price')).toHaveAttribute('aria-invalid', 'true');
    expect(w.collection.sent).toHaveLength(0);
  });

  test('editing sends only what changed with If-Match; the SKU is shown as fixed', async ({ page }) => {
    const w = productWorld([product(1, { name: 'Scale and polish', sku: 'SCALE-1', version: 3 })]);
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Edit Scale and polish' }).click();
    await expect(sheet(page)).toContainText('SCALE-1');
    await expect(sheet(page).getByLabel('SKU')).toHaveCount(0);
    await sheet(page).getByLabel('Price').fill('2800');
    await sheet(page).getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet(page)).toHaveCount(0);
    await expect(rowOf(page, 'Scale and polish')).toContainText('2,800.00');
    expect(w.item.sent).toHaveLength(1);
    expectWrite(w.item.sent[0], {
      method: 'PATCH',
      path: `${KEY}/${productId(1)}`,
      ifMatch: '"3"',
      body: { price_minor: 280000, currency: 'AED' },
    });
  });

  test('deactivating runs at once with no dialog and sends active:false; reactivating sends active:true', async ({ page }) => {
    const w = productWorld([product(1, { name: 'Scale and polish' })]);
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Deactivate Scale and polish' }).click();
    await expect(rowOf(page, 'Scale and polish')).toContainText('Inactive');
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    expectWrite(w.item.sent[0], {
      method: 'PATCH',
      path: `${KEY}/${productId(1)}`,
      ifMatch: '"1"',
      body: { active: false },
    });
    await page.getByRole('button', { name: 'Reactivate Scale and polish' }).click();
    await expect(rowOf(page, 'Scale and polish')).toContainText('Active');
    expectWrite(w.item.sent[1], {
      method: 'PATCH',
      path: `${KEY}/${productId(1)}`,
      ifMatch: '"2"', // the list was read again after the first change
      body: { active: true },
    });
  });

  test('without permission the page shows the not-permitted state and no way to add or change', async ({ page }) => {
    await mockApi(page, { [KEY]: forbidden });
    await page.goto(PAGE);
    await expect(page.locator('[data-state="forbidden"], [data-state="not-permitted"]').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add product' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^(Edit|Deactivate|Reactivate)/ })).toHaveCount(0);
  });

  test('accessibility (axe, light theme, left-to-right): the list and the open add form', async ({ browser }) => {
    const { context, page } = await themedPage(browser, 'light', 'ltr');
    const w = productWorld([product(1), product(2, { active: false, sku: null })]);
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await expect(rowOf(page, 'Sample product 1')).toBeVisible();
    await expectNoSeriousViolations(page);
    await addButton(page).click();
    await expect(sheet(page)).toBeVisible();
    await expectNoSeriousViolations(page);
    await context.close();
  });

  test('keyboard: Add opens the form, Tab walks Name, SKU, Price, Currency, Add; Escape closes it and focus returns to Add', async ({ page }) => {
    const w = productWorld();
    await mockApi(page, w.routes);
    await page.goto(PAGE);
    await addButton(page).focus();
    await page.keyboard.press('Enter');
    await expect(sheet(page).getByLabel('Name')).toBeFocused();
    await page.keyboard.type('Retainer');
    await page.keyboard.press('Tab');
    await expect(sheet(page).getByLabel('SKU')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(sheet(page).getByLabel('Price')).toBeFocused();
    await page.keyboard.type('950');
    await page.keyboard.press('Tab');
    await expect(sheet(page).getByLabel('Currency')).toBeFocused();
    await page.keyboard.type('inr');
    await page.keyboard.press('Enter'); // Enter in a field sends the form
    await expect(sheet(page)).toHaveCount(0);
    await expect(rowOf(page, 'Retainer')).toContainText('₹950.00');
    expectWrite(w.collection.sent[0], {
      method: 'POST',
      path: KEY,
      body: { name: 'Retainer', price_minor: 95000, currency: 'INR' },
    });
    await addButton(page).focus();
    await page.keyboard.press('Enter');
    await expect(sheet(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet(page)).toHaveCount(0);
    await expect(addButton(page)).toBeFocused();
  });
});
