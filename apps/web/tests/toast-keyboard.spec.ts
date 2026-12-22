// M11-16 part C: the toast's keyboard and screen-reader behaviour, on the component gallery (dev server only), where
// buttons raise a toast and one opens a dialog. Three tests. Written for the milestone close; run once locally.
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

  test('the text of a notice is on screen at once, once in the page, inside a live region that was there before it', async ({ page }) => {
    await page.clock.install({ time: new Date('2030-01-01T10:00:00Z') });
    await page.goto('/_gallery');
    await page.clock.pauseAt(new Date('2030-01-01T10:05:00Z')); // no timer runs until we say so
    const live = page.getByRole('region', { name: 'Notifications' }).locator('ol[aria-live="polite"]');
    await expect(live).toHaveCount(1); // already in the page, with no notice in it
    await expect(live.locator('[data-title]')).toHaveCount(0);
    await live.evaluate((el) => el.setAttribute('data-before', 'yes')); // the same node must be the one that gets the text
    await toastSection(page).getByRole('button', { name: 'Default', exact: true }).click();
    await expect(page.locator('[data-title]', { hasText: 'Default toast notification' })).toBeVisible();
    await expect(page.getByText('Default toast notification')).toHaveCount(1); // one element, no hidden copy
    await expect(live.locator('[data-title]', { hasText: 'Default toast notification' })).toHaveCount(1);
    await expect(live).toHaveAttribute('data-before', 'yes');
  });
});
