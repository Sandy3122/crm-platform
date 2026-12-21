// M7-18: three more sections of /reports in a real browser against a mocked API: where leads came from (ads), lost leads,
// and what was done and who started it. Each loads, is empty, fails (with a retry) and is refused on its own. Every
// mocked row carries a `revenue` amount somewhere: none of it may appear. Synthetic data only.
import type { Locator, Page, Route } from '@playwright/test';
import { expect, test } from './fixtures';
import { DIRS, expectNoSeriousViolations, SCHEMES, storageText, themedPage } from './support/forms';
import {
  AD_A,
  ADSET_A,
  ATTRIBUTION,
  AS_OF,
  CAMPAIGN_A,
  CAMPAIGN_B,
  GONE,
  LOST,
  LOST_REASONS,
  LOST_WORKFLOW,
  mockReports,
  ORIGINS,
  RANGE,
  REVENUE,
  seen,
} from './support/reports';
import { forbidden, json, serverError, slow } from './support/synthetic';

const section = (page: Page, title: string): Locator =>
  page.locator('section', { has: page.getByRole('heading', { name: title, level: 2 }) }).first();
const ads = (page: Page) => section(page, 'Funnel by ad');
const lost = (page: Page) => section(page, 'Lost leads');
const origin = (page: Page) => section(page, 'Changes by who started them');

const cells = async (row: Locator): Promise<string[]> =>
  (await row.first().locator('th[scope="row"], td').allInnerTexts()).map((x) => x.trim().replace(/\s+/g, ' '));

const CASES = [
  {
    title: 'Funnel by ad',
    url: '/v1/reports/attribution',
    ok: ATTRIBUTION,
    empty: { data_as_of: null, data: [] },
    get: ads,
  },
  {
    title: 'Lost leads',
    url: '/v1/reports/lost-reasons',
    ok: LOST,
    empty: { data_as_of: null, data: [] },
    get: lost,
  },
  {
    title: 'Changes by who started them',
    url: '/v1/reports/activity-by-origin',
    ok: ORIGINS,
    empty: { data_as_of: null, data: [] },
    get: origin,
  },
] as const;

const funnel = (page: Page) => section(page, 'Funnel by month');

/** The whole page, for looking at (with SHOTS_DIR set): the app scrolls inside its frame, so the window is made tall. */
async function full(page: Page, name: string): Promise<void> {
  const dir = process.env.SHOTS_DIR;
  if (!dir) return;
  const size = page.viewportSize() ?? { width: 1280, height: 720 };
  await page.setViewportSize({ width: size.width, height: 4200 });
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${dir}/${name}.png` });
  await page.setViewportSize(size);
}

test.describe('each new section on its own: loading, empty, error with retry, refused', () => {
  for (const c of CASES) {
    test(`${c.title}: loading is a polite status, then the table; the others are not held up`, async ({ page }) => {
      await mockReports(page, { [c.url]: slow(1200, json(c.ok)) });
      await page.goto(RANGE);
      const s = c.get(page);
      const status = s.locator('[role="status"][data-state="loading"]');
      await expect(status).toBeVisible();
      await expect(status).toHaveAttribute('aria-live', 'polite');
      await expect(status).toContainText('Loading');
      await expect(funnel(page).getByRole('table')).toBeVisible();
      await expect(s.getByRole('table')).toBeVisible();
      await expect(s.locator('[data-state="loading"]')).toHaveCount(0);
    });

    test(`${c.title}: empty says so in its own place`, async ({ page }) => {
      await mockReports(page, { [c.url]: json(c.empty) });
      await page.goto(RANGE);
      const s = c.get(page);
      await expect(s.getByText('Nothing to show for these months')).toBeVisible();
      await expect(s.locator('table')).toHaveCount(0);
      await expect(s.getByRole('alert')).toHaveCount(0);
      await expect(s.getByText('Nothing is computed yet.')).toBeVisible();
    });

    test(`${c.title}: an error has a retry that reads it again; the others draw`, async ({ page }) => {
      let failing = true;
      let calls = 0;
      await mockReports(page, {
        [c.url]: (route) => {
          calls++;
          return failing ? serverError(route) : json(c.ok)(route);
        },
      });
      await page.goto(RANGE);
      const s = c.get(page);
      const alert = s.getByRole('alert');
      await expect(alert).toBeVisible({ timeout: 15_000 });
      await expect(alert).toContainText('We could not load this report');
      await expect(funnel(page).getByRole('table')).toBeVisible();
      failing = false;
      const before = calls;
      await alert.getByRole('button', { name: 'Try again' }).click();
      await expect(s.getByRole('table')).toBeVisible();
      expect(calls).toBeGreaterThan(before);
      await expect(s.getByRole('alert')).toHaveCount(0);
    });

    test(`${c.title}: refused says so in its own place and the other sections still draw`, async ({ page }) => {
      await mockReports(page, { [c.url]: forbidden });
      await page.goto(RANGE);
      const s = c.get(page);
      await expect(s.getByText('You do not have access to this report')).toBeVisible();
      await expect(s.locator('table')).toHaveCount(0);
      await expect(funnel(page).getByRole('table')).toBeVisible();
      for (const other of CASES.filter((o) => o.title !== c.title)) {
        await expect(other.get(page).getByRole('table')).toBeVisible();
        await expect(other.get(page).getByText('You do not have access')).toHaveCount(0);
      }
      await expect(page.getByRole('heading', { name: 'Reports', level: 1 })).toBeVisible();
    });

    test(`${c.title}: reads with the two months of the range and nothing else`, async ({ page }) => {
      const calls = seen(json(c.ok));
      await mockReports(page, { [c.url]: calls });
      await page.goto(RANGE);
      await expect(c.get(page).getByRole('table')).toBeVisible();
      expect(calls.queries[0]?.get('from')).toBe('2030-01-01');
      expect(calls.queries[0]?.get('to')).toBe('2030-03-01');
      expect([...(calls.queries[0]?.keys() ?? [])].sort()).toEqual(['from', 'to']);
      await page.getByLabel('From month').fill('2029-12');
      await expect.poll(() => calls.queries.length).toBe(2);
      expect(calls.queries[1]?.get('from')).toBe('2029-12-01');
    });
  }
});

test.describe('where leads came from (ads)', () => {
  test('a real table: ids as they are, "Not known" for a missing level, "Organic or untagged" for none; activity first', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    const s = ads(page);
    const table = s.getByRole('table', { name: 'By Location, month of the step, campaign, ad set and ad' });
    await expect(table).toBeVisible();
    for (const name of ['Month', 'Campaign id', 'Ad set id', 'Ad', 'Leads', 'Booked', 'Attended']) {
      await expect(table.getByRole('columnheader', { name, exact: true })).toHaveAttribute('scope', 'col');
    }
    await expect(table.locator('th[scope="rowgroup"]')).toHaveText(['Test Location Marina']);
    await expect(s.locator('[data-note="ids"]')).toContainText('Campaigns, ad sets and ads are shown by their ids.');
    const row = (text: string) => table.getByRole('row').filter({ has: page.getByRole('cell', { name: text, exact: true }) });
    expect(await cells(table.getByRole('row').filter({ has: page.getByRole('rowheader', { name: /^Feb 2030/ }) }))).toEqual([
      'Feb 2030',
      CAMPAIGN_A,
      ADSET_A,
      AD_A,
      '4',
      '2',
      '1',
    ]);
    // a campaign with no ad set or ad: the two levels read "Not known"
    const campaignOnly = await cells(row(CAMPAIGN_B));
    expect(campaignOnly[0]).toMatch(/^Mar 2030 ?Updating/);
    expect(campaignOnly.slice(1)).toEqual([CAMPAIGN_B, 'Not known', 'Not known', '3', '1', '0']);
    // no ids at all: one cell says so
    const untagged = table.locator('td[data-untagged="true"]');
    await expect(untagged).toHaveText('Organic or untagged');
    await expect(untagged).toHaveAttribute('colspan', '3');
    expect(await cells(untagged.locator('xpath=..'))).toEqual(['Mar 2030', 'Organic or untagged', '9', '5', '4']);
    await expect(s.getByText(/Data as of \d+ hours? ago/)).toBeVisible();
    const num = table.locator('td').filter({ hasText: /^4$/ }).first();
    expect(await num.evaluate((el) => getComputedStyle(el).textAlign)).toBe('end');
    expect(await num.evaluate((el) => getComputedStyle(el).fontVariantNumeric)).toContain('tabular-nums');
    await full(page, 'reports-ads-attribution');
  });

  test('By creation month counts the cohort and says how it grows; back to By event month', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    const s = ads(page);
    await expect(s.getByRole('radio', { name: 'By event month' })).toBeChecked();
    await expect(s.getByText('Each step is counted in the month it happened.')).toBeVisible();
    await s.getByRole('radio', { name: 'By creation month' }).click();
    await expect(s.getByRole('radio', { name: 'By creation month' })).toBeChecked();
    await expect(s.getByText('Booked and attended grow as they get older.')).toBeVisible();
    const table = s.getByRole('table', { name: 'Cohorts by Location, month created, campaign, ad set and ad' });
    await expect(table).toBeVisible();
    await expect(table.getByRole('columnheader', { name: 'Month created', exact: true })).toBeVisible();
    const feb = table.getByRole('row').filter({ has: page.getByRole('rowheader', { name: /^Feb 2030/ }) });
    expect((await cells(feb)).slice(4)).toEqual(['4', '3', '2']);
    expect((await cells(table.locator('td[data-untagged="true"]').locator('xpath=..'))).slice(2)).toEqual(['8', '4', '3']);
    await s.getByRole('radio', { name: 'By event month' }).click();
    await expect(s.getByRole('table', { name: 'By Location, month of the step, campaign, ad set and ad' })).toBeVisible();
  });

  test('a Location the lookup does not list reads as such, never as its id', async ({ page }) => {
    const rows = [...ATTRIBUTION.data, { ...ATTRIBUTION.data[1], location_id: GONE }];
    await mockReports(page, { '/v1/reports/attribution': json({ ...ATTRIBUTION, data: rows }) });
    await page.goto(RANGE);
    await expect(ads(page).getByRole('rowheader', { name: 'Location not listed' })).toBeVisible();
    expect(await ads(page).innerText()).not.toContain(GONE);
  });
});

test.describe('lost leads', () => {
  test('the clinic\'s label for a code, the code itself where none is known, a workflow without its id, counts of lost', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    const s = lost(page);
    const table = s.getByRole('table', { name: 'Lost leads by reason, Location and month created' });
    await expect(table).toBeVisible();
    for (const name of ['Month created', 'Reason', 'Lost']) {
      await expect(table.getByRole('columnheader', { name, exact: true })).toHaveAttribute('scope', 'col');
    }
    await expect(table.locator('th[scope="rowgroup"]')).toHaveText(['Test Location Marina']);
    const rows = await table.locator('tbody tr:not(:has(th[scope="rowgroup"]))').all();
    const all = await Promise.all(rows.map((r) => cells(r)));
    expect(all).toEqual([
      // a retired reason keeps its label
      ['Feb 2030', 'Test no answer', '7'],
      // within a month: the clinic's reasons by code, then workflows; a month that is being recounted says so
      ['Mar 2030 Updating Numbers for this month are being recalculated and may change.', 'chose_other_clinic', '2'],
      ['Mar 2030', 'Test price too high', '4'],
      ['Mar 2030', 'Closed by a workflow (version 3)', '5'],
    ]);
    // no id of a workflow, and no code that has a label
    const text = await s.innerText();
    expect(text).not.toContain(LOST_WORKFLOW);
    expect(text).not.toContain(LOST_WORKFLOW.slice(-8));
    expect(text).not.toMatch(/too_expensive|no_answer/);
    await expect(s.locator('[data-note="scope"]')).toContainText('Only leads that are lost now are counted.');
    await expect(s.getByText(/Data as of \d+ hours? ago/)).toBeVisible();
    await full(page, 'reports-ads-lost');
  });

  test('the lookup of reasons is waited for, so a label never flashes as a code', async ({ page }) => {
    await mockReports(page, { '/v1/inquiry-lost-reasons': slow(1200, json({ data: LOST_REASONS })) });
    await page.goto(RANGE);
    const s = lost(page);
    await expect(s.locator('[data-state="loading"]')).toBeVisible();
    await expect(s.getByRole('table')).toBeVisible();
    await expect(s.getByRole('cell', { name: 'Test price too high' })).toBeVisible();
    await expect(s.getByRole('cell', { name: 'too_expensive' })).toHaveCount(0);
  });

  test('a refused lookup of reasons shows the codes as they are, with no error in the section', async ({ page }) => {
    await mockReports(page, { '/v1/inquiry-lost-reasons': forbidden });
    await page.goto(RANGE);
    const s = lost(page);
    await expect(s.getByRole('table')).toBeVisible();
    await expect(s.getByRole('cell', { name: 'too_expensive', exact: true })).toBeVisible();
    await expect(s.getByRole('cell', { name: 'no_answer', exact: true })).toBeVisible();
    await expect(s.getByRole('alert')).toHaveCount(0);
  });

  test('a row with neither a reason nor a workflow reads "No reason recorded"; duplicate rows are added up', async ({ page }) => {
    const base = LOST.data[1];
    await mockReports(page, {
      '/v1/reports/lost-reasons': json({
        ...LOST,
        data: [
          { ...base, reason_key: null, workflow: null, lost: 1 },
          { ...base, reason_key: null, workflow: null, lost: 2 },
        ],
      }),
    });
    await page.goto(RANGE);
    const table = lost(page).getByRole('table');
    await expect(table.getByRole('cell', { name: 'No reason recorded' })).toHaveCount(1);
    await expect(table.getByRole('cell', { name: '3', exact: true })).toHaveCount(1);
  });

  test('a code shown as it is keeps its own direction (bdi); a label and the workflow line need none', async ({ browser }) => {
    const { context, page } = await themedPage(browser, 'light', 'rtl');
    await mockReports(page);
    await page.goto(RANGE);
    const s = lost(page);
    await expect(s.getByRole('table')).toBeVisible();
    const code = s.locator('td[data-col="reason"]', { hasText: 'chose_other_clinic' });
    await expect(code.locator('bdi')).toHaveCount(1);
    expect(await code.locator('bdi').evaluate((el) => getComputedStyle(el).unicodeBidi)).toBe('isolate');
    await expect(s.locator('td[data-col="reason"]', { hasText: 'version 3' }).locator('bdi')).toHaveCount(0);
    await context.close();
  });
});

test.describe('what was done, and who started it', () => {
  test('a row per month and origin; staff first; unknown origins are one "Other" row; the note about a day behind', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    const s = origin(page);
    const table = s.getByRole('table', { name: 'Changes and activities by Location, month and who started them' });
    await expect(table).toBeVisible();
    for (const name of ['Month', 'Started by', 'Stage changes', 'Referrer changes', 'Activities created']) {
      await expect(table.getByRole('columnheader', { name, exact: true })).toHaveAttribute('scope', 'col');
    }
    await expect(table.locator('th[scope="rowgroup"]')).toHaveText(['Test Location Marina']);
    await expect(s.locator('[data-note="tasks-late"]')).toContainText('Activities created can be about a day behind.');
    const rows = await table.locator('tbody tr:not(:has(th[scope="rowgroup"]))').all();
    const all = await Promise.all(rows.map((r) => cells(r)));
    expect(all).toEqual([
      ['Feb 2030', 'Staff', '21', '1', '8'],
      ['Mar 2030', 'Staff', '30', '4', '12'],
      ['Mar 2030 Updating Numbers for this month are being recalculated and may change.', 'Automation', '11', '0', '6'],
      ['Mar 2030', 'Import', '50', '2', '0'],
      // the two origins this version does not know are added up: 1 + 2, 1 + 0, 1 + 3
      ['Mar 2030', 'Other', '3', '1', '4'],
    ]);
    expect(await s.innerText()).not.toMatch(/zz_/);
    await expect(s.getByText(/Data as of \d+ hours? ago/)).toBeVisible();
    await full(page, 'reports-ads-origin');
  });
});

test.describe('privacy and money', () => {
  test('no money and no revenue key anywhere, the address holds dates only, nothing is stored', async ({ page }) => {
    const searches: string[] = [];
    page.on('request', (r) => {
      if (new URL(r.url()).pathname.startsWith('/v1/reports')) searches.push(new URL(r.url()).search);
    });
    await mockReports(page);
    await page.goto(RANGE);
    for (const c of CASES) await expect(c.get(page).getByRole('table')).toBeVisible();
    const body = await page.locator('body').innerText();
    expect(body).not.toMatch(/revenue|AED|987|\$|₹|income|billed|invoice/i);
    expect(await page.content()).not.toContain(String(REVENUE));
    await expect(page.getByRole('columnheader', { name: /revenue|amount|income|price|cost|spend/i })).toHaveCount(0);
    expect(await page.title()).not.toMatch(/Marina|\d{4}-\d{2}|\d{9}/);
    const stored = await storageText(page);
    expect(stored).not.toMatch(new RegExp(`Marina|${CAMPAIGN_A}|${LOST_WORKFLOW}|no_answer|too_expensive|reports`, 'i'));
    for (const search of searches) expect(search).toMatch(/^(\?[a-z_]+=[\w:.-]+(&[a-z_]+=[\w:.-]+)*)?$/);
    expect([...new URL(page.url()).searchParams.keys()].sort()).toEqual(['from', 'to']);
    expect(page.url()).not.toMatch(new RegExp(`Marina|${CAMPAIGN_A}|${AD_A}|${LOST_WORKFLOW}`));
  });
});

test.describe('keyboard', () => {
  test('each table is a named region that takes focus with a visible ring; the basis control works with the arrow keys', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    for (const c of CASES) {
      const region = c.get(page).locator('section[aria-label]');
      await expect(region).toHaveAttribute('tabindex', '0');
      await region.focus();
      await expect(region).toBeFocused();
      expect(await region.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
    }
    const s = ads(page);
    await s.getByRole('radio', { name: 'By event month' }).focus();
    await page.keyboard.press('ArrowRight');
    // the arrow moves focus to the next choice; Space chooses it
    await expect(s.getByRole('radio', { name: 'By creation month' })).toBeFocused();
    await page.keyboard.press('Space');
    await expect(s.getByRole('radio', { name: 'By creation month' })).toBeChecked();
    await expect(s.getByRole('table', { name: /^Cohorts by Location/ })).toBeVisible();
  });

  test('Tab reaches the basis control, then the table region, in the order on the page', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    const s = ads(page);
    // the basis control is drawn before the table arrives; Tab can only reach the table region once it exists
    await expect(s.locator('section[aria-label]')).toHaveAttribute('tabindex', '0');
    await s.getByRole('radio', { name: 'By event month' }).focus();
    await page.keyboard.press('Tab');
    await expect(s.locator('section[aria-label]')).toBeFocused();
  });
});

test.describe('light, dark and right-to-left', () => {
  for (const scheme of SCHEMES) {
    for (const dir of DIRS) {
      test(`axe ${scheme} ${dir}: the three sections with data`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        await mockReports(page);
        await page.goto(RANGE);
        for (const c of CASES) await expect(c.get(page).getByRole('table')).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.dir)).toBe(dir);
        await expectNoSeriousViolations(page);
        // each new section on its own (with SHOTS_DIR set), so the last one is not cut off
        if (process.env.SHOTS_DIR) {
          for (const [n, c] of CASES.entries()) {
            await c.get(page).screenshot({ path: `${process.env.SHOTS_DIR}/reports-ads-${n + 1}-${scheme}-${dir}.png` });
          }
        }
        await context.close();
      });

      test(`axe ${scheme} ${dir}: loading, empty, error and refused`, async ({ browser }) => {
        const all = (answer: (route: Route) => unknown) =>
          Object.fromEntries(CASES.map((c) => [c.url, answer])) as Record<string, (route: Route) => unknown>;
        const states: [string, string, Record<string, (route: Route) => unknown>][] = [
          ['loading', '[data-state="loading"]', Object.fromEntries(CASES.map((c) => [c.url, slow(4000, json(c.ok))]))],
          ['empty', '[data-state="empty"]', Object.fromEntries(CASES.map((c) => [c.url, json(c.empty)]))],
          ['refused', '[data-state="not-permitted"]', all(forbidden)],
          ['error', '[data-state="error"]', all(serverError)],
        ];
        for (const [state, marker, over] of states) {
          const { context, page } = await themedPage(browser, scheme, dir);
          await mockReports(page, over as never);
          await page.goto(RANGE);
          for (const c of CASES) await expect(c.get(page).locator(marker).first()).toBeVisible({ timeout: 20_000 });
          await expectNoSeriousViolations(page);
          await full(page, `reports-ads-${state}-${scheme}-${dir}`);
          await context.close();
        }
      });
    }
  }

  test('right-to-left: ids and numbers keep their own direction, the month column is on the right, numbers at the end', async ({ browser }) => {
    const { context, page } = await themedPage(browser, 'light', 'rtl');
    await mockReports(page);
    await page.goto(RANGE);
    const table = ads(page).getByRole('table');
    await expect(table).toBeVisible();
    const id = table.locator('td bdi').first();
    expect(await id.evaluate((el) => getComputedStyle(el).unicodeBidi)).toBe('isolate');
    const heads = await table.locator('thead th').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().left));
    expect(heads[0]).toBeGreaterThan(heads[1] ?? 0);
    const cell = origin(page).locator('td[data-col="stage"]').first();
    expect(await cell.evaluate((el) => getComputedStyle(el).textAlign)).toBe('end');
    await context.close();
  });

  test('a phone width: the sections stack, the tables scroll in their own region, the page does not', async ({ browser }) => {
    const { context, page } = await themedPage(browser, 'light', 'ltr', { width: 390, height: 800 });
    await mockReports(page);
    await page.goto(RANGE);
    for (const c of CASES) await expect(c.get(page).getByRole('table')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await expectNoSeriousViolations(page);
    await context.close();
  });
});

test('data as of is the oldest recompute: the stamp is the mocked one', async ({ page }) => {
  await mockReports(page);
  await page.goto(RANGE);
  await expect(ads(page).locator('time').first()).toHaveAttribute('datetime', new RegExp(AS_OF.slice(0, 16)));
});
