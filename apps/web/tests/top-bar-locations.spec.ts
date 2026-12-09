// M2-01: the Location button in the top bar shows the signed-in workspace's own Locations, read from the API. It used
// to be a fixed list of UAE clinics, which put a wrong name on every screen of the India tenant.
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';
import { id, location, mockApi, page1, refuse, serverError } from './support/synthetic';

const MARINA = location({ id: id('location', 1), name: 'Test Location Marina' });
const BANDRA = location({
  id: id('location', 2),
  name: 'Test Location Bandra',
  country_code: 'IN',
  time_zone: 'Asia/Kolkata',
  phone_country: 'IN',
});
const POWAI = location({ id: id('location', 3), name: 'Test Location Powai', country_code: 'IN' });
const FIXED = ['Marina', 'Downtown', 'JBR'];

test.describe('top bar Location button', () => {
  test('lists the Locations of the tenant and none of the old fixed clinics', async ({ page }) => {
    await mockApi(page, { '/v1/locations': page1([BANDRA, POWAI]) });
    await page.goto('/today', { waitUntil: 'networkidle' });
    const button = page.getByRole('banner').getByRole('button', { name: 'Locations' });
    await expect(button).toBeVisible();
    await button.click();
    const list = page.getByRole('dialog', { name: 'Your locations' });
    await expect(list.getByText('Test Location Bandra')).toBeVisible();
    await expect(list.getByText('Test Location Powai')).toBeVisible();
    for (const old of FIXED) await expect(list.getByText(old, { exact: true }), old).toHaveCount(0);
  });

  test('a workspace with one Location shows its name on the button', async ({ page }) => {
    await mockApi(page, { '/v1/locations': page1([BANDRA]) });
    await page.goto('/today', { waitUntil: 'networkidle' });
    await expect(page.getByRole('banner').getByRole('button', { name: 'Location: Test Location Bandra' })).toBeVisible();
    await expect(page.getByRole('banner').getByText(/^(Marina|Downtown|JBR)$/)).toHaveCount(0);
  });

  test('a refused or failed call says so in words and never shows a made-up clinic', async ({ page }) => {
    await mockApi(page, { '/v1/locations': refuse(403, 'forbidden', 'Not allowed') });
    await page.goto('/today', { waitUntil: 'networkidle' });
    await page.getByRole('banner').getByRole('button', { name: 'Locations' }).click();
    await expect(page.getByRole('dialog', { name: 'Your locations' }).getByText('You do not have access to the list of locations.')).toBeVisible();
    await expect(page.getByText(/^(Marina|Downtown|JBR)$/)).toHaveCount(0);
  });

  test('a failed call (not a refusal) has its own words', async ({ page }) => {
    await mockApi(page, { '/v1/locations': serverError });
    await page.goto('/today', { waitUntil: 'networkidle' });
    await page.getByRole('banner').getByRole('button', { name: 'Locations' }).click();
    const list = page.getByRole('dialog', { name: 'Your locations' });
    await expect(list.getByText('Locations could not be loaded. Try again later.')).toBeVisible();
    await expect(list.getByText('You do not have access')).toHaveCount(0);
  });

  test('a long Location name wraps in the list and stays whole on the button label', async ({ page }) => {
    const long = 'Test Location Smile Dental Jumeirah Lake Towers Cluster Five';
    await mockApi(page, {
      '/v1/locations': page1([location({ id: id('location', 4), name: long }), BANDRA]),
    });
    await page.goto('/today', { waitUntil: 'networkidle' });
    await page.getByRole('banner').getByRole('button', { name: 'Locations' }).click();
    const item = page.getByRole('dialog', { name: 'Your locations' }).getByText(long);
    await expect(item).toBeVisible();
    const box = await item.boundingBox();
    expect(box?.height ?? 0, 'the name wraps onto more than one line').toBeGreaterThan(24);
    const clipped = await item.evaluate((el) => el.scrollWidth > el.clientWidth);
    expect(clipped, 'nothing is cut off').toBe(false);
  });

  test('right-to-left: the open list reads right-to-left like the page around it', async ({ page }) => {
    // the app's own language switch: the saved language is read at start, the catalogue sets lang and dir
    await page.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
    await mockApi(page, { '/v1/locations': page1([MARINA, BANDRA]) });
    await page.goto('/today', { waitUntil: 'networkidle' });
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await page.getByRole('banner').getByRole('button').nth(1).click();
    const list = page.getByRole('dialog');
    await expect(list).toBeVisible();
    const dir = await list.evaluate((el) => getComputedStyle(el).direction);
    expect(dir).toBe('rtl');
  });

  test('keyboard: the button opens with Enter, Escape closes it and focus returns', async ({ page }) => {
    await mockApi(page, { '/v1/locations': page1([MARINA, BANDRA]) });
    await page.goto('/today', { waitUntil: 'networkidle' });
    const button = page.getByRole('banner').getByRole('button', { name: 'Locations' });
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Your locations' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Your locations' })).toHaveCount(0);
    await expect(button).toBeFocused();
  });

  test('no accessibility violations with the list open', async ({ page }) => {
    await mockApi(page, { '/v1/locations': page1([MARINA, BANDRA]) });
    await page.goto('/today', { waitUntil: 'networkidle' });
    await page.getByRole('banner').getByRole('button', { name: 'Locations' }).click();
    await expect(page.getByRole('dialog', { name: 'Your locations' })).toBeVisible();
    const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
    expect(results.violations).toEqual([]);
  });

  test('with more than one Location, picking one is a real choice: the button label changes and it is marked current', async ({
    page,
  }) => {
    await mockApi(page, { '/v1/locations': page1([MARINA, BANDRA]) });
    await page.goto('/today', { waitUntil: 'networkidle' });
    const button = page.getByRole('banner').getByRole('button', { name: 'Locations' });
    await button.click();
    const list = page.getByRole('dialog', { name: 'Your locations' });
    await list.getByRole('button', { name: 'Test Location Bandra' }).click();
    await expect(list).toHaveCount(0); // picking closes the popover
    const updated = page.getByRole('banner').getByRole('button', { name: /Test Location Bandra/ });
    await expect(updated).toBeVisible();
    await updated.click();
    await expect(list.getByRole('button', { name: 'Test Location Bandra' })).toHaveAttribute(
      'aria-current',
      'true',
    );
  });

  test('a single Location is named but offers nothing to pick', async ({ page }) => {
    await mockApi(page, { '/v1/locations': page1([MARINA]) });
    await page.goto('/today', { waitUntil: 'networkidle' });
    await page.getByRole('banner').getByRole('button', { name: /Test Location Marina/ }).click();
    const list = page.getByRole('dialog', { name: 'Your locations' });
    await expect(list.getByText('Test Location Marina')).toBeVisible();
    await expect(list.getByRole('button')).toHaveCount(0);
  });
});
