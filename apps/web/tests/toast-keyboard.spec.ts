// M11-16 part C: the toast's keyboard and screen-reader behaviour, on the component gallery (dev server only), where
// buttons raise a toast and one opens a dialog. Two tests. Written for the milestone close; run once locally.
import { expect, test } from './fixtures';

// the gallery's own Toast section (other sections have buttons with the same names)
const toastSection = (page: import('@playwright/test').Page) =>
  page.locator('section').filter({ has: page.getByRole('heading', { name: 'Toast', exact: true }) });

test.describe('toast: keyboard and screen readers', () => {
  test('F6 moves focus into the notice, Escape closes it and focus goes back to where it was', async ({ page }) => {
    await page.goto('/_gallery');
    const raise = toastSection(page).getByRole('button', { name: 'Default', exact: true });
    await raise.click();
    await expect(page.locator('[data-title]', { hasText: 'Default toast notification' })).toBeVisible();
    await raise.focus();
    await page.keyboard.press('F6');
    await expect(page.getByRole('button', { name: 'Close notification' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-title]')).toHaveCount(0);
    await expect(raise).toBeFocused(); // not the page body

    // Alt+T does the same
    await raise.click();
    await raise.focus();
    await page.keyboard.press('Alt+KeyT');
    await expect(page.getByRole('button', { name: 'Close notification' })).toBeFocused();
  });

  test('a notice is still in the accessibility tree while a dialog is open', async ({ page }) => {
    await page.goto('/_gallery');
    await toastSection(page).getByRole('button', { name: 'Info', exact: true }).click();
    await page.getByRole('button', { name: 'Open Dialog' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    // the rest of the page is hidden from screen readers now; the notices are not
    const region = page.getByRole('region', { name: 'Notifications' });
    await expect(region).toBeVisible();
    await expect(region.getByText('New appointment request pending')).toBeVisible();
  });
});
