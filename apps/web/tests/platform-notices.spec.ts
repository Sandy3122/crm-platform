// M17-22: the platform team's notices in the CRM shell, in a real browser against a mocked API. What the server sends shows
// as a platform banner above every page; a person dismisses one for themselves (a keyed POST, nothing kept in the browser);
// focus never drops when the banner goes; a failed dismissal says so; a list that cannot be read shows nothing (the banner
// is a courtesy). One accessibility pass; screenshots in light, dark and right-to-left only with SHOTS_DIR.
// Browser specs run at the milestone close. Synthetic text only.
import { expect, test } from './fixtures';
import { DIRS, expectNoSeriousViolations, SCHEMES, shot, storageText, themedPage } from './support/forms';
import { json, mockApi, serverError } from './support/synthetic';

const PAGE = '/settings/workspace/usage';
const N1 = '01900000-0000-7000-8000-00000000a001';
const N2 = '01900000-0000-7000-8000-00000000a002';
const notice = (id: string, title: string, text: string) => ({
  id,
  title,
  text,
  starts_at: '2030-03-01T08:00:00.000Z',
  ends_at: '2099-03-08T20:00:00.000Z',
});
const TWO = {
  items: [
    notice(N1, 'Planned work on Sunday', 'The CRM is read-only from 02:00 to 03:00.\nNothing is lost.'),
    notice(N2, 'New: saved views', 'Save a filtered list and open it again in one click.'),
  ],
};

test.describe('platform notices', () => {
  test('shows each notice as plain text, and a dismissal hides it with a keyed request and moves focus on', async ({ page }) => {
    const sent: { url: string; key: string | null }[] = [];
    await mockApi(page, {
      '/v1/notices': json({ items: [...TWO.items, notice(`${N1.slice(0, -1)}3`, '<b>Not bold</b>', 'x')] }),
      '/v1/notices/:id/dismiss': (route) => {
        sent.push({ url: route.request().url(), key: route.request().headers()['idempotency-key'] ?? null });
        return route.fulfill({ status: 204, body: '' });
      },
    });
    await page.goto(PAGE);
    const region = page.locator('[data-platform-notices]');
    await expect(region).toHaveAttribute('aria-live', 'polite');
    await expect(region.locator('[data-notice]')).toHaveCount(3);
    await expect(region).toContainText('Planned work on Sunday');
    await expect(region).toContainText('Nothing is lost.');
    // markup in a title is text, never markup
    await expect(region.getByText('<b>Not bold</b>')).toBeVisible();
    await expect(region.locator('b')).toHaveCount(0);

    await page.getByRole('button', { name: 'Dismiss notice: Planned work on Sunday' }).click();
    await expect(region.locator('[data-notice]')).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Dismiss notice: New: saved views' })).toBeFocused();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toContain(`/v1/notices/${N1}/dismiss`);
    expect(sent[0]?.key).toBeTruthy();
    // nothing about the notice or the dismissal is kept in the browser
    expect(await storageText(page)).not.toContain(N1);
  });

  test('a failed dismissal says so and keeps the notice; a list that cannot be read shows no banner', async ({ page }) => {
    await mockApi(page, { '/v1/notices': json(TWO), '/v1/notices/:id/dismiss': serverError });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Dismiss notice: Planned work on Sunday' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'could not be dismissed' })).toBeVisible();
    await expect(page.locator('[data-notice]')).toHaveCount(2);

    await mockApi(page, { '/v1/notices': serverError });
    await page.goto(PAGE);
    await expect(page.getByRole('heading', { name: 'Usage and plan', level: 1 })).toBeVisible();
    await expect(page.locator('[data-platform-notices]')).toBeAttached();
    await expect(page.locator('[data-notice]')).toHaveCount(0);
  });

  test('no serious accessibility problem with two notices', async ({ page }) => {
    await mockApi(page, { '/v1/notices': json(TWO) });
    await page.goto(PAGE);
    await expect(page.locator('[data-notice]')).toHaveCount(2);
    await expectNoSeriousViolations(page);
  });

  test('screenshots: light, dark and right-to-left', async ({ browser }) => {
    test.skip(!process.env.SHOTS_DIR, 'screenshots only when SHOTS_DIR is set');
    for (const scheme of SCHEMES)
      for (const dir of DIRS) {
        if (scheme === 'dark' && dir === 'rtl') continue;
        const { context, page } = await themedPage(browser, scheme, dir);
        await mockApi(page, { '/v1/notices': json(TWO) });
        await page.goto(PAGE);
        await expect(page.locator('[data-notice]')).toHaveCount(2);
        await shot(page, `platform-notices-${scheme}-${dir}`);
        await context.close();
      }
  });
});
