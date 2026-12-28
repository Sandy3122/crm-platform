// M17-22: the platform team's notices in the CRM shell, in a real browser against a mocked API. What the server sends shows
// as a platform banner above every page: one notice cut to three lines with Show more, two or more folded into one row; a
// person dismisses one for themselves (a keyed POST, nothing kept in the browser); focus never drops when the banner goes;
// a failed dismissal says so; a list that cannot be read shows nothing (the banner is a courtesy); the page stays usable on
// a phone. One accessibility pass; screenshots in light, dark and right-to-left only with SHOTS_DIR.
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
  test('two or more fold into one row; opened, each is plain text and a dismissal sends a keyed request and moves focus on', async ({ page }) => {
    const sent: { url: string; key: string | null }[] = [];
    await mockApi(page, {
      '/v1/notices': json({ items: [...TWO.items, notice(`${N1.slice(0, -1)}3`, '<b>Not bold</b>', 'x')] }),
      '/v1/notices/:id/dismiss': (route) => {
        sent.push({ url: route.request().url(), key: route.request().headers()['idempotency-key'] ?? null });
        return route.fulfill({ status: 204, body: '' });
      },
    });
    await page.goto(PAGE);
    const area = page.locator('[data-platform-notices]');
    await expect(area).toContainText('3 notices from the platform team');
    await expect(area.locator('[data-notice]')).toHaveCount(0);
    await area.getByRole('button', { name: 'Show all' }).click();
    const list = page.getByRole('region', { name: 'Notices from the platform team' });
    await expect(list.locator('[data-notice]')).toHaveCount(3);
    await expect(list).toContainText('Nothing is lost.');
    // markup in a title is text, never markup
    await expect(list.getByText('<b>Not bold</b>')).toBeVisible();
    await expect(list.locator('b')).toHaveCount(0);

    await page.getByRole('button', { name: 'Dismiss notice: Planned work on Sunday' }).click();
    await expect(area.locator('[data-notice]')).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Dismiss notice: New: saved views' })).toBeFocused();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toContain(`/v1/notices/${N1}/dismiss`);
    expect(sent[0]?.key).toBeTruthy();
    // nothing about the notice or the dismissal is kept in the browser
    expect(await storageText(page)).not.toContain(N1);
  });

  test('one long notice is cut to three lines with Show more, and the page stays usable at 390 px', async ({ page }) => {
    const long = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of a long notice about planned work.`).join('\n');
    await page.setViewportSize({ width: 390, height: 800 });
    await mockApi(page, { '/v1/notices': json({ items: [notice(N1, 'Planned work on Sunday', long)] }) });
    await page.goto(PAGE);
    const area = page.locator('[data-platform-notices]');
    const more = area.getByRole('button', { name: 'Show more' });
    await expect(more).toBeVisible();
    const box = await area.boundingBox();
    expect(box?.height ?? 999).toBeLessThan(800 * 0.4);
    await more.click();
    await expect(area.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true');
    await expect(area).toContainText('Line 12 of a long notice');
  });

  test('a failed dismissal says so and keeps the notice; a list that cannot be read shows no banner', async ({ page }) => {
    await mockApi(page, { '/v1/notices': json({ items: [TWO.items[0]] }), '/v1/notices/:id/dismiss': serverError });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Dismiss notice: Planned work on Sunday' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'could not be dismissed' })).toBeVisible();
    await expect(page.locator('[data-notice]')).toHaveCount(1);

    await mockApi(page, { '/v1/notices': serverError });
    await page.goto(PAGE);
    await expect(page.getByRole('heading', { name: 'Usage and plan', level: 1 })).toBeVisible();
    await expect(page.locator('[data-platform-notices] [aria-live="polite"]')).toBeAttached();
    await expect(page.locator('[data-notice]')).toHaveCount(0);
  });

  test('no serious accessibility problem with two notices opened', async ({ page }) => {
    await mockApi(page, { '/v1/notices': json(TWO) });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Show all' }).click();
    await expect(page.locator('[data-notice]')).toHaveCount(2);
    await expectNoSeriousViolations(page);
  });

  test('screenshots: light, dark and right-to-left, and a phone', async ({ browser }) => {
    test.skip(!process.env.SHOTS_DIR, 'screenshots only when SHOTS_DIR is set');
    for (const scheme of SCHEMES)
      for (const dir of DIRS) {
        if (scheme === 'dark' && dir === 'rtl') continue;
        const { context, page } = await themedPage(browser, scheme, dir);
        await mockApi(page, { '/v1/notices': json(TWO) });
        await page.goto(PAGE);
        await page.locator('[data-platform-notices] button[aria-expanded]').click();
        await expect(page.locator('[data-notice]')).toHaveCount(2);
        await shot(page, `platform-notices-${scheme}-${dir}`);
        await context.close();
      }
    const { context, page } = await themedPage(browser, 'light', 'ltr', { width: 390, height: 800 });
    await mockApi(page, { '/v1/notices': json({ items: [TWO.items[0]] }) });
    await page.goto(PAGE);
    await expect(page.locator('[data-notice]')).toHaveCount(1);
    await shot(page, 'platform-notices-phone');
    await context.close();
  });
});
