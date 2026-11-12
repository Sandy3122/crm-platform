// UI1-09: Settings > Customisation > Words in a real browser. Read only and honest: the words every record type shows
// today, and the note that choosing your own words is not available yet. No box that cannot save. Axe in light, dark
// and right-to-left. Synthetic data only.
import { expect, test } from './fixtures';
import { DIRS, expectNoSeriousViolations, SCHEMES, themedPage } from './support/forms';
import { mockApi } from './support/synthetic';

const PAGE = '/settings/customisation/words';

test.describe('words', () => {
  test('lists the five record types with the words in use and says changing them is not available', async ({ page }) => {
    await mockApi(page, {});
    await page.goto(PAGE);
    await expect(page.getByRole('heading', { name: 'Words', level: 1 })).toBeVisible();
    const rows = page.getByRole('table', { name: 'Words' }).getByRole('row');
    await expect(rows).toHaveCount(6);
    await expect(rows.nth(1)).toContainText('Contact');
    await expect(rows.nth(3)).toContainText('Lead');
    await expect(rows.nth(3)).toContainText('Leads');
    await expect(page.getByText('Choosing your own words is not available yet.')).toBeVisible();
    await expect(page.getByRole('textbox')).toHaveCount(0); // no box that cannot save
  });

  test('the sidebar lists Words under Customisation', async ({ page }) => {
    await mockApi(page, {});
    await page.goto(PAGE);
    const nav = page.getByRole('navigation', { name: 'Settings', exact: true });
    await expect(nav.getByRole('link', { name: 'Words' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Words' })).toHaveAttribute('aria-current', 'page');
  });
});

for (const scheme of SCHEMES) {
  for (const dir of DIRS) {
    test(`words: ${scheme} ${dir}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, dir);
      await mockApi(page, {});
      await page.goto(PAGE);
      await expect(page.getByRole('table', { name: 'Words' })).toBeVisible();
      await expectNoSeriousViolations(page);
      await context.close();
    });
  }
}
