// The light/dark choice (owner report: "I am not able to change the UI from dark mode to light mode"). The user menu's
// three theme items did nothing and the palette's "Toggle theme" flipped from an unset value, so on a dark system the
// first press changed nothing. lib/theme.ts is now the one place: the menu and the palette both use it.
import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { mockApi, page1 } from './support/synthetic';

const DARK_BG = 'rgb(0, 0, 0)';

const html = (page: Page) => page.locator('html');
const bodyBg = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
const attr = (page: Page) => page.evaluate(() => document.documentElement.getAttribute('data-theme'));

async function openMenu(page: Page) {
  await page.getByRole('button', { name: 'User menu' }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  // the popover fades in: wait until it is fully drawn (axe would otherwise read colours half way through the fade)
  await expect
    .poll(() => page.getByRole('menu').evaluate((el) => getComputedStyle(el.closest('[data-trigger]') ?? el).opacity))
    .toBe('1');
}
async function choose(page: Page, name: 'Light theme' | 'Dark theme' | 'System theme') {
  await openMenu(page);
  await page.getByRole('menuitemradio', { name }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
}
async function start(page: Page) {
  await mockApi(page, { '/v1/locations': page1([]) });
  await page.goto('/today', { waitUntil: 'networkidle' });
}

test.describe('theme, operating system in dark mode', () => {
  test.use({ colorScheme: 'dark' });

  test('with nothing chosen the page follows the system and the menu says System', async ({ page }) => {
    await start(page);
    expect(await attr(page)).toBeNull();
    expect(await bodyBg(page)).toBe(DARK_BG);
    await openMenu(page);
    await expect(page.getByRole('menuitemradio', { name: 'System theme' })).toBeChecked();
    await expect(page.getByRole('menuitemradio', { name: 'Light theme' })).not.toBeChecked();
    // Sign out is not one of the choices
    await expect(page.getByRole('menuitem', { name: 'Sign out' })).toBeVisible();
  });

  test('Light, then reload (remembered), then System, then Dark', async ({ page }) => {
    await start(page);
    await choose(page, 'Light theme');
    await expect(html(page)).toHaveAttribute('data-theme', 'light');
    const light = await bodyBg(page);
    expect(light).not.toBe(DARK_BG);

    await page.reload({ waitUntil: 'networkidle' });
    await expect(html(page)).toHaveAttribute('data-theme', 'light');
    expect(await bodyBg(page)).toBe(light);
    await openMenu(page);
    await expect(page.getByRole('menuitemradio', { name: 'Light theme' })).toBeChecked();
    await page.keyboard.press('Escape');

    await choose(page, 'System theme');
    expect(await attr(page)).toBeNull();
    expect(await bodyBg(page)).toBe(DARK_BG); // the emulated system is dark
    await page.emulateMedia({ colorScheme: 'light' });
    expect(await bodyBg(page)).toBe(light); // and the page follows the system when it changes
    await page.emulateMedia({ colorScheme: 'dark' });
    expect(await bodyBg(page)).toBe(DARK_BG);
    expect(await page.evaluate(() => localStorage.getItem('crm-theme'))).toBeNull();

    await choose(page, 'Dark theme');
    await expect(html(page)).toHaveAttribute('data-theme', 'dark');
    expect(await bodyBg(page)).toBe(DARK_BG);
    expect(await page.evaluate(() => localStorage.getItem('crm-theme'))).toBe('dark');
  });

  test('a saved choice is shown on the very first paint (no flash of the system theme)', async ({ page, context }) => {
    await context.addInitScript(() => localStorage.setItem('crm-theme', 'light'));
    await page.addInitScript(() => {
      // the attribute must be there before React renders anything into #root
      new MutationObserver((_, obs) => {
        if (document.getElementById('root')?.childElementCount) {
          (window as unknown as { __themeAtFirstRender: string | null }).__themeAtFirstRender =
            document.documentElement.getAttribute('data-theme');
          obs.disconnect();
        }
      }).observe(document, { childList: true, subtree: true });
    });
    await start(page);
    expect(await page.evaluate(() => (window as unknown as { __themeAtFirstRender: string | null }).__themeAtFirstRender)).toBe('light');
  });

  test('"Toggle theme" in the palette flips from the dark system to light on the FIRST press, and the menu follows', async ({
    page,
  }) => {
    await start(page);
    await page.keyboard.press('Control+k');
    await page.getByRole('option', { name: 'Toggle theme' }).click();
    await expect(html(page)).toHaveAttribute('data-theme', 'light');
    expect(await bodyBg(page)).not.toBe(DARK_BG);
    expect(await page.evaluate(() => localStorage.getItem('crm-theme'))).toBe('light');
    // the menu stays mounted: it must show the new choice
    await openMenu(page);
    await expect(page.getByRole('menuitemradio', { name: 'Light theme' })).toBeChecked();
    await expect(page.getByRole('menuitemradio', { name: 'System theme' })).not.toBeChecked();
    await page.keyboard.press('Escape');
    // a second press flips back
    await page.keyboard.press('Control+k');
    await page.getByRole('option', { name: 'Toggle theme' }).click();
    await expect(html(page)).toHaveAttribute('data-theme', 'dark');
  });

  test('the menu works with the keyboard alone', async ({ page }) => {
    await start(page);
    await page.getByRole('button', { name: 'User menu' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toBeVisible();
    // the focus is inside the menu; walk to "Light theme" and choose it
    await page.keyboard.press('Home');
    await expect(page.getByRole('menuitemradio', { name: 'Light theme' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(html(page)).toHaveAttribute('data-theme', 'light');
    await expect(page.getByRole('menu')).toHaveCount(0);
    // the focus goes back to the trigger
    await expect(page.getByRole('button', { name: 'User menu' })).toBeFocused();
    // Arrow keys and Space choose "Dark theme"
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitemradio', { name: 'Dark theme' })).toBeFocused();
    await page.keyboard.press('Space');
    await expect(html(page)).toHaveAttribute('data-theme', 'dark');
    // Space chooses and leaves the menu open (react-aria's behaviour for a choice list); Escape closes it
    await expect(page.getByRole('menuitemradio', { name: 'Dark theme' })).toBeChecked();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'User menu' })).toBeFocused();
    // choosing the one already chosen keeps it chosen
    await page.keyboard.press('Enter');
    await expect(page.getByRole('menu')).toBeVisible();
    await page.getByRole('menuitemradio', { name: 'Dark theme' }).click();
    await expect(html(page)).toHaveAttribute('data-theme', 'dark');
    await openMenu(page);
    await expect(page.getByRole('menuitemradio', { name: 'Dark theme' })).toBeChecked();
  });

  test('axe finds nothing with the menu open, in dark and in light', async ({ page }) => {
    await start(page);
    for (const theme of ['Dark theme', 'Light theme'] as const) {
      await choose(page, theme);
      await openMenu(page);
      const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
      expect(results.violations, `${theme}: ${results.violations.map((v) => v.id).join(', ')}`).toEqual([]);
      await page.keyboard.press('Escape');
    }
  });

  test('the choice works when the browser refuses storage (it holds for the session)', async ({ page }) => {
    await page.addInitScript(() => {
      Storage.prototype.getItem = () => {
        throw new Error('storage blocked');
      };
      Storage.prototype.setItem = () => {
        throw new Error('storage blocked');
      };
      Storage.prototype.removeItem = () => {
        throw new Error('storage blocked');
      };
    });
    await start(page);
    await expect(page.getByRole('button', { name: 'User menu' })).toBeVisible(); // the app itself still starts
    await choose(page, 'Light theme');
    await expect(html(page)).toHaveAttribute('data-theme', 'light');
    expect(await bodyBg(page)).not.toBe(DARK_BG);
    await openMenu(page);
    await expect(page.getByRole('menuitemradio', { name: 'Light theme' })).toBeChecked();
  });

  test('the choice is the only thing kept in browser storage, and it is not personal data', async ({ page }) => {
    await start(page);
    await choose(page, 'Light theme');
    const keys = await page.evaluate(() => Object.keys(localStorage));
    expect(keys).toEqual(['crm-theme']);
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).toBe('{"crm-theme":"light"}');
  });

  test('only this app is asked for anything', async ({ page }) => {
    const foreign: string[] = [];
    page.on('request', (req) => {
      if (!['localhost', '127.0.0.1'].includes(new URL(req.url()).hostname)) foreign.push(req.url());
    });
    await start(page);
    await choose(page, 'Light theme');
    await page.keyboard.press('Control+k');
    await page.getByRole('option', { name: 'Toggle theme' }).click();
    expect(foreign).toEqual([]);
  });
});

test.describe('theme, operating system in light mode', () => {
  test.use({ colorScheme: 'light' });

  test('Dark gives the dark canvas, and "Toggle theme" goes back to light', async ({ page }) => {
    await start(page);
    const light = await bodyBg(page);
    expect(light).not.toBe(DARK_BG);
    await choose(page, 'Dark theme');
    expect(await bodyBg(page)).toBe(DARK_BG);
    await page.keyboard.press('Control+k');
    await page.getByRole('option', { name: 'Toggle theme' }).click();
    expect(await bodyBg(page)).toBe(light);
  });
});
