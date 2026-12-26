// Notices (M17-22) with the API mocked: the list with its states, making a notice (the count of businesses before saving,
// no reason chosen in advance, the first wrong field focused, plain text only), ending one early, Cancel returning focus,
// the error state apart from the empty one, and support allowed but billing not. Runs only at the milestone close.
// Budget: at most 10 tests for the screen.
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { mockBusinesses } from './business-mock';
import { mockOpsApi } from './mock-api';
import { mockNotices, NOTICE_LIVE } from './notices-mock';

async function open(page: Page, role: 'owner' | 'support' | 'billing', opts: Parameters<typeof mockNotices>[1] = {}) {
  await mockOpsApi(page, { role, next: 'totp', signedIn: true });
  await mockBusinesses(page);
  const m = await mockNotices(page, opts);
  await page.goto('/notices');
  return m;
}
/** a radio or checkbox of the form, by its words (react-aria draws the box over a hidden input) */
const choose = (page: Page, words: string) => page.locator('form').getByText(words, { exact: true }).click();
const pick = async (page: Page, select: RegExp, option: string) => {
  await page.getByRole('button', { name: select }).click();
  await page.getByRole('option', { name: option }).click();
};

test.describe('notices', () => {
  test('the list shows each notice with its state, audience and dates; no axe violation', async ({ page }) => {
    await open(page, 'owner');
    const table = page.getByRole('region', { name: /3 notices/ });
    await expect(table).toBeVisible();
    await expect(table.getByRole('row', { name: /Planned work on Sunday/ })).toContainText('Showing');
    await expect(table.getByRole('row', { name: /Planned work on Sunday/ })).toContainText('Plan 2');
    await expect(table.getByRole('row', { name: /New: saved views/ })).toContainText('Ended');
    // an ended notice has nothing to change
    await expect(
      table.getByRole('row', { name: /New: saved views/ }).getByRole('button', { name: /^Change notice/ }),
    ).toHaveCount(0);
    const more = table.getByRole('button', { name: 'Show all the text of Planned work on Sunday' });
    await more.click();
    await expect(table.getByRole('button', { name: 'Hide the text of Planned work on Sunday' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
    expect(r.violations.map((v) => v.id)).toEqual([]);
  });

  test('making a notice: problems first (first field focused), plain text only, the count shown, then saved', async ({ page }) => {
    const { sent } = await open(page, 'support');
    await page.getByRole('button', { name: 'New notice' }).click();
    await expect(page.getByLabel('Title')).toBeFocused();
    await page.getByRole('button', { name: 'Save notice' }).click();
    await expect(page.getByLabel('Title')).toBeFocused();
    await expect(page.getByText('Choose who sees the notice.')).toBeVisible();
    await page.getByLabel('Title').fill('Planned work');
    await page.getByLabel('Text', { exact: true }).fill('Read <b>this</b>');
    await choose(page, 'Every business');
    await expect(page.locator('[data-notice-count]')).toHaveText('Reaches 12 businesses right now.');
    await pick(page, /Reason/, 'Planned work');
    await page.getByRole('button', { name: 'Save notice' }).click();
    await expect(page.getByLabel('Text', { exact: true })).toBeFocused();
    await expect(page.getByText('Plain text only.')).toBeVisible();
    await page.getByLabel('Text', { exact: true }).fill('Read-only from 02:00.');
    await page.getByRole('button', { name: 'Save notice' }).click();
    await expect(page.locator('[data-notice-result]')).toBeFocused();
    await expect(page.locator('[data-notice-result]')).toHaveText('Notice saved. It shows from its start time.');
    const made = sent.find((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/ops/v1/notices');
    expect(made?.postDataJSON()).toMatchObject({ title: 'Planned work', audience: 'all', reason: 'planned_work' });
    // the text travels in the body only, never in an address
    expect(sent.some((r) => r.url().includes('Read-only'))).toBe(false);
  });

  test('a country audience counts its businesses; a 422 from the server lands on its field', async ({ page }) => {
    await open(page, 'owner', {
      saveProblem: { status: 422, body: { status: 422, code: 'validation_failed', errors: [{ field: 'countryCodes', code: 'unknown' }] } },
    });
    await page.getByRole('button', { name: 'New notice' }).click();
    await page.getByLabel('Title').fill('Holiday hours');
    await page.getByLabel('Text', { exact: true }).fill('Support answers later on Friday.');
    await choose(page, 'Businesses in some countries');
    await choose(page, 'India');
    await expect(page.locator('[data-notice-count]')).toHaveText('Reaches 1 business right now.');
    await pick(page, /Reason/, 'Planned work');
    await page.getByRole('button', { name: 'Save notice' }).click();
    await expect(page.getByText('One of these no longer exists. Check the list.')).toBeVisible();
    await expect(page.getByRole('checkbox', { name: 'United Arab Emirates' })).toBeFocused();
  });

  test('changing chosen businesses shows their names; Remove moves focus on; Cancel returns focus', async ({ page }) => {
    await open(page, 'owner');
    const chosen = page.getByRole('button', { name: 'Change notice: Your new sign-in page' });
    await chosen.click();
    const remove = page.getByRole('button', { name: 'Remove Harbour Smile Studio' });
    await expect(remove).toBeVisible();
    await remove.click();
    await expect(page.getByLabel('Find a business')).toBeFocused();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(chosen).toBeFocused();

    const change = page.getByRole('button', { name: 'Change notice: Planned work on Sunday' });
    await change.click();
    await expect(page.getByLabel('Title')).toHaveValue('Planned work on Sunday');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByLabel('Title')).toHaveCount(0);
    await expect(change).toBeFocused();
  });

  test('ending a notice early asks for a reason, then says so and the list shows it ended', async ({ page }) => {
    const { sent } = await open(page, 'owner');
    await page.getByRole('button', { name: 'Change notice: Planned work on Sunday' }).click();
    await page.getByRole('button', { name: 'End now' }).click();
    await expect(page.getByText('Fill this in.')).toBeVisible();
    await pick(page, /Reason/, 'Correcting an earlier entry');
    await page.getByRole('button', { name: 'End now' }).click();
    await expect(page.locator('[data-notice-result]')).toHaveText('Notice ended. Businesses no longer see it.');
    await expect(page.getByRole('row', { name: /Planned work on Sunday/ })).toContainText('Ended');
    const ended = sent.find((r) => r.url().endsWith(`/notices/${NOTICE_LIVE}/end`));
    expect(ended?.postDataJSON()).toEqual({ reason: 'correction' });
  });

  test('a list that cannot be loaded shows the error with Try again, not the empty state', async ({ page }) => {
    await open(page, 'owner', { listStatus: 500 });
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(page.getByText('No notices yet')).toHaveCount(0);
  });

  test('billing does not see the menu entry and gets the no-permission state', async ({ page }) => {
    const { sent } = await open(page, 'billing');
    await expect(page.getByRole('link', { name: 'Notices' })).toHaveCount(0);
    await expect(page.getByText('Your role does not include this page.', { exact: false })).toBeVisible();
    expect(sent).toHaveLength(0);
  });
});

const looks = [
  { name: 'light', scheme: 'light' as const, locale: 'en' },
  { name: 'dark', scheme: 'dark' as const, locale: 'en' },
  { name: 'rtl', scheme: 'light' as const, locale: 'ar' },
];
for (const look of looks)
  test(`screenshots notices ${look.name}`, async ({ page }) => {
    test.skip(!process.env.SHOTS_DIR, 'screenshots only when SHOTS_DIR is set');
    await page.emulateMedia({ colorScheme: look.scheme });
    await page.addInitScript((locale) => localStorage.setItem('crm-ops-locale', locale), look.locale);
    await page.setViewportSize({ width: 1280, height: 900 });
    await open(page, 'owner');
    await page.locator('table').first().waitFor();
    await page.screenshot({ path: `${process.env.SHOTS_DIR}/ops-notices-${look.name}.png`, fullPage: true });
    await page.getByRole('button', { name: 'New notice' }).click();
    await choose(page, 'Businesses on some plans');
    await page.getByRole('button', { name: 'Save notice' }).click();
    await page.screenshot({ path: `${process.env.SHOTS_DIR}/ops-notices-form-${look.name}.png`, fullPage: true });
  });
