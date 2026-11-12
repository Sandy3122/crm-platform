// UI1-04: Settings > Lead settings > Inactivity rule in a real browser against a mocked API. The two-step change
// (preview first, then apply "from now on" or "also close the waiting ones"), the exact requests, the progress of a
// background close, the refusals in words, the not-permitted state and axe in light, dark and right-to-left.
import { expect, expectWrite, recordWrites, test } from './fixtures';
import { DIRS, expectNoSeriousViolations, SCHEMES, themedPage } from './support/forms';
import { forbidden, id, json, mockApi, refuse } from './support/synthetic';

const PAGE = '/settings/lead-settings/inactivity';
const SETTING = {
  days: 30,
  min: 7,
  max: 90,
  platform_min: 1,
  platform_max: 365,
  version: 2,
  mode: 'forward',
  effective_from: '2030-01-01T00:00:00.000Z',
};
const PREVIEW_ID = id('stage', 70);
const CHANGE_ID = id('stage', 71);

/** The settings call: GET answers the rule; a POST here is the apply. */
const rule = (reply: ReturnType<typeof json> = json({ id: CHANGE_ID, version: 3 }, 202)) =>
  recordWrites(json(SETTING), [reply]);
const preview = (wouldClose = 4) =>
  recordWrites(json({ preview_id: PREVIEW_ID, would_close: wouldClose, as_of: '2030-01-02T00:00:00.000Z' }, 201));

test.describe('inactivity rule', () => {
  test('shows the current rule and the range this tenant may use', async ({ page }) => {
    await mockApi(page, { '/v1/inquiry-settings/inactivity': rule() });
    await page.goto(PAGE);
    await expect(page.getByRole('heading', { name: 'Inactivity rule', level: 1 })).toBeVisible();
    await expect(page.getByText('Close after 30 days without activity')).toBeVisible();
    await expect(page.getByText(/Your range is 7 to 90 days/)).toBeVisible();
    await expect(page.getByLabel('Days without activity')).toHaveValue('30');
  });

  test('preview sends only the days, shows the count, and Apply "from now on" sends the preview id and mode', async ({ page }) => {
    const settings = rule();
    const previewing = preview(4);
    await mockApi(page, {
      '/v1/inquiry-settings/inactivity': settings,
      '/v1/inquiry-settings/inactivity/preview': previewing,
    });
    await page.goto(PAGE);
    await page.getByLabel('Days without activity').fill('60');
    await page.getByRole('button', { name: 'Preview what this closes' }).click();
    await expect(page.getByText('4 open leads would close now.')).toBeVisible();
    expect(previewing.sent).toHaveLength(1);
    expectWrite(previewing.sent[0], { method: 'POST', path: '/v1/inquiry-settings/inactivity/preview', body: { days: 60 } });
    expect(settings.sent).toHaveLength(0); // nothing is applied by a preview
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(page.getByText('Saved: 60 days, from now on.')).toBeVisible();
    expectWrite(settings.sent[0], {
      method: 'POST',
      path: '/v1/inquiry-settings/inactivity',
      body: { preview_id: PREVIEW_ID, mode: 'forward' },
    });
  });

  test('"also close the waiting ones" sends mode backlog and follows the background close to its end', async ({ page }) => {
    const settings = rule();
    let reads = 0;
    await mockApi(page, {
      '/v1/inquiry-settings/inactivity': settings,
      '/v1/inquiry-settings/inactivity/preview': preview(3),
      '/v1/inquiry-settings/inactivity/changes/:id': (route) => {
        reads += 1;
        return json(
          reads === 1
            ? { id: CHANGE_ID, state: 'running', mode: 'backlog', version: 1, planned: 3, closed: 1, skipped: 0 }
            : { id: CHANGE_ID, state: 'done', mode: 'backlog', version: 2, planned: 3, closed: 2, skipped: 1 },
        )(route);
      },
    });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Preview what this closes' }).click();
    await page.getByText('Also close the leads counted above, in the background.').click();
    await expect(page.getByRole('radio', { name: /Also close the leads counted above/ })).toBeChecked();
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    expectWrite(settings.sent[0], {
      method: 'POST',
      path: '/v1/inquiry-settings/inactivity',
      body: { preview_id: PREVIEW_ID, mode: 'backlog' },
    });
    await expect(page.getByText('Closing leads: 1 of 3 done.')).toBeVisible();
    await expect(page.getByText('Done: 2 leads closed, 1 skipped because they changed meanwhile.')).toBeVisible({
      timeout: 10_000,
    });
  });

  test('a changed number hides the old preview, so a count is never applied to another number', async ({ page }) => {
    await mockApi(page, {
      '/v1/inquiry-settings/inactivity': rule(),
      '/v1/inquiry-settings/inactivity/preview': preview(4),
    });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Preview what this closes' }).click();
    await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeVisible();
    await page.getByLabel('Days without activity').fill('45');
    await expect(page.getByRole('button', { name: 'Apply', exact: true })).toHaveCount(0);
  });

  test('a number outside the range, or not a number, is caught in the form and nothing is sent', async ({ page }) => {
    const previewing = preview();
    await mockApi(page, {
      '/v1/inquiry-settings/inactivity': rule(),
      '/v1/inquiry-settings/inactivity/preview': previewing,
    });
    await page.goto(PAGE);
    for (const bad of ['3', '120', 'abc', '']) {
      await page.getByLabel('Days without activity').fill(bad);
      await page.getByRole('button', { name: 'Preview what this closes' }).click();
      await expect(page.getByText('Enter a whole number from 7 to 90.').first()).toBeVisible();
    }
    expect(previewing.sent).toHaveLength(0);
  });

  test('the server refusals are said in words: an expired preview on Apply', async ({ page }) => {
    await mockApi(page, {
      '/v1/inquiry-settings/inactivity': rule(refuse(409, 'preview_expired', 'The preview is older than 24 hours.')),
      '/v1/inquiry-settings/inactivity/preview': preview(),
    });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Preview what this closes' }).click();
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByText(/Saved:/)).toHaveCount(0);
  });

  test('without permission the page shows the not-permitted state', async ({ page }) => {
    await mockApi(page, { '/v1/inquiry-settings/inactivity': forbidden });
    await page.goto(PAGE);
    await expect(page.locator('[data-state="forbidden"], [data-state="not-permitted"]').first()).toBeVisible();
  });

  test('keeps nothing typed in browser storage or the address', async ({ page }) => {
    await mockApi(page, { '/v1/inquiry-settings/inactivity': rule(), '/v1/inquiry-settings/inactivity/preview': preview() });
    await page.goto(PAGE);
    await page.getByLabel('Days without activity').fill('61');
    await page.getByRole('button', { name: 'Preview what this closes' }).click();
    expect(new URL(page.url()).search).toBe('');
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage).filter((k) => k !== 'crm-locale'),
      session: Object.keys(sessionStorage),
    }));
    expect(stored).toEqual({ local: [], session: [] });
  });
});

for (const scheme of SCHEMES) {
  for (const dir of DIRS) {
    test(`inactivity rule with a preview open: ${scheme} ${dir}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, dir);
      await mockApi(page, { '/v1/inquiry-settings/inactivity': rule(), '/v1/inquiry-settings/inactivity/preview': preview() });
      await page.goto(PAGE);
      await page.getByRole('button').filter({ has: page.locator('svg') }).filter({ hasText: /\S/ }).first().waitFor();
      await page.getByRole('form').or(page.locator('form')).locator('button[type="submit"]').click();
      await expect(page.getByRole('radiogroup')).toBeVisible();
      await expectNoSeriousViolations(page);
      await context.close();
    });
  }
}
