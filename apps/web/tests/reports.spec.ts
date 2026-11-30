// M7-13: the Reports screen (/reports) in a real browser against a mocked API: the funnel by Location and month, the
// funnel by source with its Activity and Cohort views, the records behind a count in a side sheet (focus return, Escape,
// Load more, an empty page), every designed state of a section (loading, empty, error with retry, refused while the
// other section still draws), the pending marker, the month range (and what is sent), keyboard-only use, and axe in
// light, dark and right-to-left. Every funnel row in the mocks carries a `revenue` amount: none of it may appear.
// Synthetic data only.
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { expectNoSeriousViolations, SCHEMES, DIRS, shot, storageText, themedPage } from './support/forms';
import {
  AS_OF,
  BY_SOURCE,
  CELL_ONE,
  CELL_TWO,
  DEIRA,
  FUNNEL,
  GONE,
  MARINA,
  mockReports,
  RANGE,
  REVENUE,
  seen,
  cellPages,
} from './support/reports';
import { forbidden, id, json, page1, refuse, serverError, slow } from './support/synthetic';

const section = (page: Page, title: string): Locator =>
  page.locator('section', { has: page.getByRole('heading', { name: title, level: 2 }) }).first();
const funnel = (page: Page) => section(page, 'Funnel by month');
const bySource = (page: Page) => section(page, 'Funnel by source');
const count = (scope: Locator | Page, text: string, place = 'Test Location Marina', month = 'Mar 2030') =>
  scope.getByRole('button', { name: new RegExp(`^${text}, ${place}, ${month}`) });
const rowFor = (scope: Locator, month: string, place: string): Locator =>
  scope
    .locator('tbody', { has: scope.page().getByRole('rowheader', { name: place, exact: true }) })
    .getByRole('row')
    .filter({ has: scope.page().getByRole('rowheader', { name: new RegExp(`^${month}`) }) });

test.describe('funnel by Location and month', () => {
  test('a real table: caption, column headers, a row group per Location, a month per row, counts as numbers', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    await expect(page.getByRole('heading', { name: 'Reports', level: 1 })).toBeVisible();
    const table = funnel(page).getByRole('table', { name: 'Leads, bookings and attendance by Location and month' });
    await expect(table).toBeVisible();
    await expect(table.locator('caption')).toBeVisible();
    for (const name of ['Month', 'Leads', 'Booked', 'Attended']) {
      await expect(table.getByRole('columnheader', { name })).toHaveAttribute('scope', 'col');
    }
    // known Locations by name, then the one the lookup does not list, under a neutral word
    const groups = await table.locator('tbody > tr:first-child > th[scope="rowgroup"]').allInnerTexts();
    expect(groups.map((g) => g.trim())).toEqual(['Test Location Deira', 'Test Location Marina', 'Location not listed']);
    // months run oldest first inside the Marina group
    const marina = table.locator('tbody', { has: page.getByRole('rowheader', { name: 'Test Location Marina', exact: true }) });
    expect(await marina.locator('th[scope="row"]').allInnerTexts()).toEqual([
      expect.stringContaining('Jan 2030'),
      expect.stringContaining('Feb 2030'),
      expect.stringContaining('Mar 2030'),
    ]);
    await expect(count(table, '10 leads', 'Test Location Marina', 'Jan 2030')).toHaveText('10');
    // a zero is plain text, not a button
    await expect(table.getByRole('button', { name: /^0 /})).toHaveCount(0);
    await expect(rowFor(table, 'Mar 2030', 'Test Location Deira').getByRole('cell').first()).toHaveText('3');
    // numbers are right-aligned (end) with tabular figures
    const cell = marina.locator('td[data-step="enquiries"]').first();
    expect(await cell.evaluate((el) => getComputedStyle(el).textAlign)).toBe('end');
    expect(await cell.evaluate((el) => getComputedStyle(el).fontVariantNumeric)).toContain('tabular-nums');
    await shot(page, 'reports-ltr-light');
  });

  test('the scroll region is a named region that takes focus', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    const region = funnel(page).locator('section[aria-label]');
    await expect(region).toHaveAttribute('tabindex', '0');
    await region.focus();
    await expect(region).toBeFocused();
  });

  test('says when the numbers are from and marks a month that is still being recalculated', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    await expect(funnel(page).locator('time')).toHaveAttribute('datetime', AS_OF);
    await expect(funnel(page).getByText('Data as of 2 hours ago')).toBeVisible();
    const marks = funnel(page).locator('[data-pending="true"]');
    await expect(marks).toHaveCount(1);
    await expect(marks).toContainText('Updating');
    await expect(marks).toContainText('Numbers for this month are being recalculated and may change.');
    // it sits in the March row of Marina and nowhere else
    await expect(rowFor(funnel(page), 'Mar 2030', 'Test Location Marina').locator('[data-pending="true"]')).toHaveCount(1);
    await expect(rowFor(funnel(page), 'Mar 2030', 'Test Location Deira').locator('[data-pending="true"]')).toHaveCount(0);
  });

  test('never shows a Location id, money or a revenue column, even when the answer carries revenue', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    await expect(funnel(page).getByRole('table')).toBeVisible();
    await expect(bySource(page).getByRole('table')).toBeVisible();
    const body = await page.locator('body').innerText();
    expect(body).not.toContain(GONE);
    expect(body).not.toContain(MARINA.id);
    for (const view of ['By event month', 'By creation month']) {
      await bySource(page).getByRole('radio', { name: view }).click();
      const text = await page.locator('main, body').first().innerText();
      expect(text).not.toMatch(/revenue|AED|987|\$|₹|income|billed|invoice/i);
    }
    expect(await page.content()).not.toContain(String(REVENUE));
    await expect(page.getByRole('columnheader', { name: /revenue|amount|income/i })).toHaveCount(0);
  });

  test('nothing computed yet: no "data as of", and it says so', async ({ page }) => {
    await mockReports(page, { '/v1/reports/funnel': json({ data_as_of: null, data: [] }) });
    await page.goto(RANGE);
    await expect(funnel(page).getByText('Nothing to show for these months')).toBeVisible();
    await expect(funnel(page).getByText('Nothing is computed yet.')).toBeVisible();
    await expect(funnel(page).locator('time')).toHaveCount(0);
    // the other section is not affected
    await expect(bySource(page).getByRole('table')).toBeVisible();
  });
});

test.describe('funnel by source', () => {
  test('By event month is the default; By creation month shows the age of the group; a source that is not known says so', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    const s = bySource(page);
    const toggle = s.getByRole('group', { name: 'Count by' }).or(s.getByRole('radiogroup', { name: 'Count by' }));
    await expect(toggle).toBeVisible();
    await expect(s.getByRole('radio', { name: 'By event month' })).toBeChecked();
    const table = s.getByRole('table');
    await expect(table.locator('caption')).toHaveText('By Location, month of the step and source');
    for (const name of ['Month', 'Source', 'Leads', 'Booked', 'Attended', 'Leads captured', 'Leads imported']) {
      await expect(table.getByRole('columnheader', { name, exact: true })).toBeVisible();
    }
    // codes become words
    await expect(table.getByRole('cell', { name: 'Meta Ads', exact: true })).toBeVisible();
    await expect(table.getByRole('cell', { name: 'Website', exact: true })).toBeVisible();
    await expect(table.getByRole('cell', { name: 'Walk-in', exact: true })).toBeVisible();
    await expect(table.getByRole('cell', { name: 'Source not known', exact: true })).toBeVisible();
    await expect(table.getByText('meta_ads')).toHaveCount(0);
    // captured and imported (enquiries) sit beside the activity counts
    const metaRow = table.getByRole('row').filter({ has: page.getByRole('cell', { name: 'Meta Ads', exact: true }) });
    await expect(metaRow.getByRole('cell').nth(1)).toHaveText('6'); // activity enquiries
    await expect(metaRow.getByRole('cell').nth(4)).toHaveText('5'); // captured
    await expect(metaRow.getByRole('cell').nth(5)).toHaveText('1'); // imported
    await expect(table.getByText(/months? old/)).toHaveCount(0);

    await s.getByRole('radio', { name: 'By creation month' }).click();
    await expect(s.getByRole('radio', { name: 'By creation month' })).toBeChecked();
    await expect(table.locator('caption')).toHaveText('Cohorts by Location, month created and source');
    await expect(table.getByRole('columnheader', { name: 'Month created' })).toBeVisible();
    await expect(table.getByRole('columnheader', { name: 'Age' })).toBeVisible();
    await expect(table.getByRole('columnheader', { name: 'Leads captured' })).toHaveCount(0);
    await expect(table.getByText('1 month old')).toBeVisible();
    await page.waitForTimeout(300); // the toggle's colour change settles, for the screenshot
    await expect(table.getByText('Created this month').first()).toBeVisible();
    const cohortMeta = table.getByRole('row').filter({ has: page.getByRole('cell', { name: 'Meta Ads', exact: true }) });
    await expect(cohortMeta.getByRole('cell').nth(2)).toHaveText('5'); // booked, cohort basis
    await shot(page, 'reports-cohort-ltr-light');
    // and back
    await s.getByRole('radio', { name: 'By event month' }).click();
    await expect(table.locator('caption')).toHaveText('By Location, month of the step and source');
  });

  test('an older cohort says how old it is, in the right number form', async ({ page }) => {
    const rows = BY_SOURCE.data.map((r) => ({ ...r, maturity_months: 5 }));
    await mockReports(page, { '/v1/reports/funnel-by-source': json({ ...BY_SOURCE, data: rows }) });
    await page.goto(RANGE);
    await bySource(page).getByRole('radio', { name: 'By creation month' }).click();
    await expect(bySource(page).getByText('5 months old').first()).toBeVisible();
  });

  test('a pending month is marked here too, and a count here is plain text (no drill-down)', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    await expect(bySource(page).locator('[data-pending="true"]')).toHaveCount(1);
    await expect(bySource(page).getByRole('button')).toHaveCount(0);
  });
});

test.describe('states of a section', () => {
  test('loading: a polite status in each section, then the rows', async ({ page }) => {
    await mockReports(page, {
      '/v1/reports/funnel': slow(1200, json(FUNNEL)),
      '/v1/reports/funnel-by-source': slow(1200, json(BY_SOURCE)),
    });
    await page.goto(RANGE);
    const status = funnel(page).locator('[role="status"][data-state="loading"]');
    await expect(status).toBeVisible();
    await expect(status).toHaveAttribute('aria-live', 'polite');
    await expect(status).toContainText('Loading');
    await expect(bySource(page).locator('[role="status"][data-state="loading"]')).toBeVisible();
    await shot(page, 'reports-loading');
    await expect(funnel(page).getByRole('table')).toBeVisible();
    await expect(funnel(page).locator('[data-state="loading"]')).toHaveCount(0);
  });

  test('empty: nothing to show for these months', async ({ page }) => {
    await mockReports(page, {
      '/v1/reports/funnel': json({ data_as_of: null, data: [] }),
      '/v1/reports/funnel-by-source': json({ data_as_of: null, data: [] }),
    });
    await page.goto(RANGE);
    for (const s of [funnel(page), bySource(page)]) {
      await expect(s.getByText('Nothing to show for these months')).toBeVisible();
      await expect(s.getByRole('table')).toHaveCount(0);
    }
    await shot(page, 'reports-empty');
  });

  test('error: says so with a retry; the retry reads the report again and shows it', async ({ page }) => {
    let failing = true;
    let calls = 0;
    await mockReports(page, {
      '/v1/reports/funnel': (route) => {
        calls++;
        return failing ? serverError(route) : json(FUNNEL)(route);
      },
    });
    await page.goto(RANGE);
    const alert = funnel(page).getByRole('alert');
    // the screen reads a failed report again on its own (twice), so the alert comes after those
    await expect(alert).toBeVisible({ timeout: 15_000 });
    await expect(alert).toContainText('We could not load this report');
    await shot(page, 'reports-error');
    // the other section was not touched
    await expect(bySource(page).getByRole('table')).toBeVisible();
    failing = false;
    const before = calls;
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(funnel(page).getByRole('table')).toBeVisible();
    expect(calls).toBeGreaterThan(before);
    await expect(funnel(page).getByRole('alert')).toHaveCount(0);
  });

  test('partial (some Locations hidden): only the Locations the person may read are listed, with no gap, no zero row and no word about it', async ({ page }) => {
    const mine = (r: { location_id: string }) => r.location_id === MARINA.id;
    await mockReports(page, {
      '/v1/locations': page1([MARINA]),
      '/v1/reports/funnel': json({ ...FUNNEL, data: FUNNEL.data.filter(mine) }),
      '/v1/reports/funnel-by-source': json({ ...BY_SOURCE, data: BY_SOURCE.data.filter(mine) }),
    });
    await page.goto(RANGE);
    for (const s of [funnel(page), bySource(page)]) {
      const table = s.getByRole('table');
      await expect(table).toBeVisible();
      await expect(table.locator('th[scope="rowgroup"]')).toHaveText(['Test Location Marina']);
    }
    const text = await page.locator('main, body').first().innerText();
    expect(text).not.toMatch(/Deira|hidden|not listed|restricted|other locations/i);
    // the numbers are Marina's own: three months of 10, 8 and 12 enquiries, nothing added for a Location that is not shown
    const enquiries = await funnel(page).locator('td[data-step="enquiries"]').allInnerTexts();
    expect(enquiries.map((x) => x.trim())).toEqual(['10', '8', '12']);
    await shot(page, 'reports-some-locations');
  });

  test('the Location names are awaited: a slow lookup never shows "Location not listed" for a Location that is only loading', async ({ page }) => {
    const known = (r: { location_id: string }) => r.location_id !== GONE;
    await mockReports(page, {
      '/v1/locations': slow(1500, page1([MARINA, DEIRA])),
      '/v1/reports/funnel': json({ ...FUNNEL, data: FUNNEL.data.filter(known) }),
      '/v1/reports/funnel-by-source': json(BY_SOURCE),
    });
    await page.goto(RANGE);
    await expect(funnel(page).locator('[data-state="loading"]')).toBeVisible();
    await expect(funnel(page).getByRole('table')).toHaveCount(0);
    await expect(page.getByText('Location not listed')).toHaveCount(0);
    await expect(funnel(page).getByRole('table')).toBeVisible();
    await expect(page.getByText('Location not listed')).toHaveCount(0);
    await expect(funnel(page).getByRole('rowheader', { name: 'Test Location Deira' })).toBeVisible();
  });

  test('a refused Locations lookup still shows the report, under the neutral word', async ({ page }) => {
    await mockReports(page, { '/v1/locations': forbidden });
    await page.goto(RANGE);
    await expect(funnel(page).getByRole('table')).toBeVisible();
    await expect(funnel(page).getByRole('rowheader', { name: 'Location not listed' }).first()).toBeVisible();
    expect(await page.locator('body').innerText()).not.toContain(MARINA.id);
  });

  test('partial: a refused section says so in its own place; the other still draws and the page keeps working', async ({ page }) => {
    await mockReports(page, { '/v1/reports/funnel-by-source': forbidden });
    await page.goto(RANGE);
    await expect(bySource(page).getByText('You do not have access to this report')).toBeVisible();
    await expect(bySource(page).getByRole('table')).toHaveCount(0);
    await expect(funnel(page).getByRole('table')).toBeVisible();
    await expect(funnel(page).getByText('You do not have access')).toHaveCount(0);
    await shot(page, 'reports-partial');
    // the other way round
    await mockReports(page, { '/v1/reports/funnel': forbidden });
    await page.goto(`${RANGE}&x=1`);
    await expect(funnel(page).getByText('You do not have access to this report')).toBeVisible();
    await expect(bySource(page).getByRole('table')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Reports', level: 1 })).toBeVisible();
  });
});

test.describe('the records behind a count', () => {
  test('a count opens a side sheet with the records; each is a link to its Lead; Escape closes and focus returns', async ({ page }) => {
    const cells = seen(cellPages);
    await mockReports(page, { '/v1/reports/funnel/cells': cells });
    await page.goto(RANGE);
    const button = count(funnel(page), '12 leads');
    await expect(button).toBeVisible();
    await button.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Leads in Mar 2030' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Test Location Marina');
    // what was asked for: ids, a month and a step; no name
    expect(cells.queries[0]?.get('location_id')).toBe(MARINA.id);
    expect(cells.queries[0]?.get('period')).toBe('2030-03-01');
    expect(cells.queries[0]?.get('step')).toBe('enquiries');
    expect([...(cells.queries[0]?.keys() ?? [])].sort()).toEqual(['limit', 'location_id', 'period', 'step']);
    // the records, labelled like the Leads list
    const first = dialog.locator(`a[href="/leads/${CELL_ONE.id}"]`);
    await expect(first).toHaveText('Test stage 1');
    await expect(first).toHaveAttribute('aria-label', /^Test stage 1, lead, created .*, Test Location Marina$/);
    await expect(dialog.locator(`a[href="/leads/${CELL_TWO.id}"]`)).toHaveText('Test stage 2');
    await expect(dialog.getByText('Won', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Website').first()).toBeVisible();
    await expect(dialog.getByText('2 loaded')).toBeVisible();
    await expect(dialog.getByText(CELL_ONE.id)).toHaveCount(0);
    await shot(page, 'reports-sheet-ltr-light');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(button).toBeFocused();
  });

  test('Load more reads the next page with its cursor and adds the records', async ({ page }) => {
    const cells = seen(cellPages);
    await mockReports(page, { '/v1/reports/funnel/cells': cells });
    await page.goto(RANGE);
    await count(funnel(page), '7 booked').click();
    const dialog = page.getByRole('dialog', { name: 'Booked in Mar 2030' });
    await expect(dialog.getByText('2 loaded')).toBeVisible();
    expect(cells.queries[0]?.get('step')).toBe('booked');
    await dialog.getByRole('button', { name: 'Load more' }).click();
    await expect(dialog.getByText('3 loaded')).toBeVisible();
    expect(cells.queries[1]?.get('cursor')).toBe('cursor-1');
    await expect(dialog.getByRole('link')).toHaveCount(3);
    await expect(dialog.getByRole('button', { name: 'Load more' })).toHaveCount(0);
  });

  test('the Close button closes it and focus returns to the count', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    const button = count(funnel(page), '5 attended');
    await button.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(button).toBeFocused();
  });

  test('a viewer who cannot open Leads gets an empty page, and it says so', async ({ page }) => {
    await mockReports(page, {
      '/v1/reports/funnel/cells': json({ data: [], next_cursor: null }),
      '/v1/inquiry-stages': forbidden,
    });
    await page.goto(RANGE);
    await count(funnel(page), '3 leads', 'Test Location Deira').click();
    const dialog = page.getByRole('dialog', { name: 'Leads in Mar 2030' });
    await expect(dialog.getByText('No records you can open in this cell')).toBeVisible();
    await expect(dialog.getByRole('link')).toHaveCount(0);
    await expect(dialog).toContainText('Test Location Deira');
    // the sheet has finished sliding in before it is photographed
    await expect(page.locator('[data-entering], [data-exiting]')).toHaveCount(0);
    await page.waitForTimeout(300);
    await shot(page, 'reports-sheet-empty');
  });

  test('the sheet names the Location that was asked for, in its heading area and on every record', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    await count(funnel(page), '3 leads', 'Test Location Deira').click();
    const dialog = page.getByRole('dialog', { name: 'Leads in Mar 2030' });
    await expect(dialog.getByRole('link')).toHaveCount(2);
    await expect(dialog.locator('p').filter({ hasText: 'Test Location Deira' })).toHaveCount(2);
    await expect(dialog.getByRole('link').first()).toHaveAttribute('aria-label', /Test Location Deira$/);
    await expect(dialog).not.toContainText('Test Location Marina');
  });

  test('records still list when the stage names are refused: "Unknown stage", never an id', async ({ page }) => {
    await mockReports(page, { '/v1/inquiry-stages': forbidden });
    await page.goto(RANGE);
    await count(funnel(page), '12 leads').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator(`a[href="/leads/${CELL_ONE.id}"]`)).toHaveText('Unknown stage');
    await expect(dialog.getByText(id('stage', 1))).toHaveCount(0);
  });

  test('a failed read of the records has a retry; a Location the lookup does not list reads as such', async ({ page }) => {
    let failing = true;
    await mockReports(page, {
      '/v1/reports/funnel/cells': (route) => (failing ? serverError(route) : cellPages(route)),
    });
    await page.goto(RANGE);
    await count(funnel(page), '2 leads', 'Location not listed', 'Feb 2030').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Location not listed');
    await expect(dialog.getByRole('alert')).toContainText('We could not load these records', { timeout: 15_000 });
    failing = false;
    await dialog.getByRole('button', { name: 'Try again' }).click();
    await expect(dialog.getByRole('link')).toHaveCount(2);
    expect(await dialog.innerText()).not.toContain(GONE);
  });

  test('a refused read of the records says so in the sheet and leaves the page alone', async ({ page }) => {
    await mockReports(page, { '/v1/reports/funnel/cells': refuse(403, 'forbidden', 'Forbidden') });
    await page.goto(RANGE);
    await count(funnel(page), '12 leads').click();
    await expect(page.getByRole('dialog').getByText('You do not have access to this report')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(funnel(page).getByRole('table')).toBeVisible();
  });
});

test.describe('the months', () => {
  test('the default is the last 6 months ending this month, sent as first-of-month dates', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2030-03-15T12:00:00Z'));
    const funnelCalls = seen(json(FUNNEL));
    const sourceCalls = seen(json(BY_SOURCE));
    await mockReports(page, { '/v1/reports/funnel': funnelCalls, '/v1/reports/funnel-by-source': sourceCalls });
    await page.goto('/reports');
    await expect(funnel(page).getByRole('table')).toBeVisible();
    expect(funnelCalls.queries[0]?.get('from')).toBe('2029-10-01');
    expect(funnelCalls.queries[0]?.get('to')).toBe('2030-03-01');
    expect(sourceCalls.queries[0]?.get('from')).toBe('2029-10-01');
    expect(sourceCalls.queries[0]?.get('to')).toBe('2030-03-01');
    await expect(page.getByLabel('From month')).toHaveValue('2029-10');
    await expect(page.getByLabel('To month')).toHaveValue('2030-03');
    // the hint is the fields' description whether or not there is a problem
    await expect(page.getByLabel('From month')).toHaveAccessibleDescription('Up to 36 months.');
    await expect(page.getByLabel('To month')).toHaveAccessibleDescription('Up to 36 months.');
  });

  test('choosing months reads both reports again; the address holds the two dates and nothing else', async ({ page }) => {
    const funnelCalls = seen(json(FUNNEL));
    const sourceCalls = seen(json(BY_SOURCE));
    await mockReports(page, { '/v1/reports/funnel': funnelCalls, '/v1/reports/funnel-by-source': sourceCalls });
    await page.goto(RANGE);
    await expect(funnel(page).getByRole('table')).toBeVisible();
    await page.getByLabel('From month').fill('2029-11');
    await expect.poll(() => funnelCalls.queries.length).toBe(2);
    expect(funnelCalls.queries[1]?.get('from')).toBe('2029-11-01');
    expect(funnelCalls.queries[1]?.get('to')).toBe('2030-03-01');
    expect(sourceCalls.queries[1]?.get('from')).toBe('2029-11-01');
    await page.getByLabel('To month').fill('2030-05');
    await expect.poll(() => funnelCalls.queries.length).toBe(3);
    expect(funnelCalls.queries[2]?.get('to')).toBe('2030-05-01');
    const url = new URL(page.url());
    expect(url.pathname).toBe('/reports');
    expect([...url.searchParams.keys()].sort()).toEqual(['from', 'to']);
    expect(url.searchParams.get('from')).toBe('2029-11-01');
    expect(url.searchParams.get('to')).toBe('2030-05-01');
  });

  test('a range that cannot be asked for says why, keeps the last good one and sends nothing', async ({ page }) => {
    const funnelCalls = seen(json(FUNNEL));
    await mockReports(page, { '/v1/reports/funnel': funnelCalls });
    await page.goto(RANGE);
    await expect(funnel(page).getByRole('table')).toBeVisible();
    await page.getByLabel('From month').fill('2030-05'); // after the last month
    await expect(page.getByRole('alert').filter({ hasText: 'cannot be after' })).toBeVisible();
    await expect(page.getByLabel('From month')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByLabel('From month')).toHaveAccessibleDescription(/cannot be after the last month/);
    await page.getByLabel('From month').fill('2020-01'); // 123 months
    await expect(page.getByRole('alert').filter({ hasText: 'at most 36 months' })).toBeVisible();
    expect(funnelCalls.queries).toHaveLength(1);
    await expect(funnel(page).getByRole('table')).toBeVisible(); // the last good range is still on screen
    // 36 months is allowed
    await page.getByLabel('From month').fill('2027-04');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect.poll(() => funnelCalls.queries.length).toBe(2);
    expect(funnelCalls.queries[1]?.get('from')).toBe('2027-04-01');
  });

  test('an address that is not a valid range is ignored: the default is used', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2030-03-15T12:00:00Z'));
    const funnelCalls = seen(json(FUNNEL));
    await mockReports(page, { '/v1/reports/funnel': funnelCalls });
    await page.goto('/reports?from=<b>x</b>&to=2030-02-31');
    await expect(funnel(page).getByRole('table')).toBeVisible();
    expect(funnelCalls.queries[0]?.get('from')).toBe('2029-10-01');
    await page.goto('/reports?from=2030-03-01&to=2030-01-01');
    await expect.poll(() => funnelCalls.queries.length).toBeGreaterThan(1);
    expect(funnelCalls.queries.at(-1)?.get('from')).toBe('2029-10-01');
  });
});

test.describe('privacy and the page frame', () => {
  test('the title is the fixed one; nothing is kept in the browser; the requests carry dates, ids and codes only', async ({ page }) => {
    const requests: string[] = [];
    page.on('request', (r) => {
      if (new URL(r.url()).pathname.startsWith('/v1/reports')) requests.push(new URL(r.url()).search);
    });
    await mockReports(page);
    await page.goto(RANGE);
    await count(funnel(page), '12 leads').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    expect(await page.title()).not.toMatch(/Marina|Deira|Test stage|\d{4}-\d{2}/);
    const stored = await storageText(page);
    expect(stored).not.toMatch(/Marina|Deira|reports|Test stage/i);
    for (const search of requests) expect(search).toMatch(/^(\?[a-z_]+=[\w:.-]+(&[a-z_]+=[\w:.-]+)*)?$/); // the queues read has no query at all
    expect(page.url()).not.toMatch(/Marina|Deira/);
  });

  test('the Reports item in the menu opens the screen', async ({ page }) => {
    await mockReports(page);
    await page.goto('/');
    await page.getByRole('link', { name: 'Reports' }).first().click();
    await expect(page).toHaveURL(/\/reports$/);
    await expect(page.getByRole('heading', { name: 'Reports', level: 1 })).toBeVisible();
    await expect(page.getByText('Coming soon')).toHaveCount(0);
  });
});

test.describe('keyboard', () => {
  test('Tab reaches the months, the table region, the toggle and a count; Enter opens; Escape closes; focus returns', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    await expect(funnel(page).getByRole('table')).toBeVisible();
    await page.getByLabel('From month').focus();
    const target = count(funnel(page), '12 leads');
    const visited: string[] = [];
    let reached = false;
    for (let i = 0; i < 80 && !reached; i++) {
      await page.keyboard.press('Tab');
      visited.push(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName ?? ''));
      reached = await target.evaluate((el) => el === document.activeElement);
    }
    expect(reached, 'the count is reachable with Tab alone').toBe(true);
    expect(visited.some((v) => v === 'Leads, bookings and attendance by Location and month')).toBe(true);
    await expect(target).toBeFocused();
    await page.keyboard.press('Space');
    await expect(page.getByRole('dialog')).toBeVisible();
    // focus is inside the sheet, and Tab does not leave it
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(target).toBeFocused();
  });

  test('the toggle works with the keyboard: arrows move, Space chooses', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    const activity = bySource(page).getByRole('radio', { name: 'By event month' });
    await activity.focus();
    await page.keyboard.press('ArrowRight');
    // the arrow moves focus to the next choice; Space chooses it
    await expect(bySource(page).getByRole('radio', { name: 'By creation month' })).toBeFocused();
    await page.keyboard.press('Space');
    await expect(bySource(page).getByRole('radio', { name: 'By creation month' })).toBeChecked();
    await expect(bySource(page).getByRole('table').locator('caption')).toContainText('Cohorts');
  });
});

test.describe('light, dark and right-to-left', () => {
  for (const scheme of SCHEMES) {
    for (const dir of DIRS) {
      test(`axe ${scheme} ${dir}: the page, the cohort view and an open sheet`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        await mockReports(page);
        await page.goto(RANGE);
        await expect(funnel(page).getByRole('table')).toBeVisible();
        await expect(bySource(page).getByRole('table')).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.dir)).toBe(dir);
        await expectNoSeriousViolations(page);
        await shot(page, `reports-${scheme}-${dir}`);
        await bySource(page).getByRole('radio', { name: 'By creation month' }).click();
        await expectNoSeriousViolations(page);
        await shot(page, `reports-cohort-${scheme}-${dir}`);
        await page.locator('[data-step="enquiries"] button').first().click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await expect(page.getByRole('dialog').getByRole('link').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `reports-sheet-${scheme}-${dir}`);
        await context.close();
      });

      test(`axe ${scheme} ${dir}: loading, empty, error and refused`, async ({ browser }) => {
        const states: [string, Record<string, (r: import('@playwright/test').Route) => unknown>][] = [
          ['loading', { '/v1/reports/funnel': slow(4000, json(FUNNEL)), '/v1/reports/funnel-by-source': slow(4000, json(BY_SOURCE)) }],
          ['empty', { '/v1/reports/funnel': json({ data_as_of: null, data: [] }), '/v1/reports/funnel-by-source': json({ data_as_of: null, data: [] }) }],
          ['refused', { '/v1/reports/funnel': forbidden, '/v1/reports/funnel-by-source': forbidden }],
          ['error', { '/v1/reports/funnel': serverError, '/v1/reports/funnel-by-source': serverError }],
        ];
        for (const [state, over] of states) {
          const { context, page } = await themedPage(browser, scheme, dir);
          await mockReports(page, over as never);
          await page.goto(RANGE);
          const marker = { loading: '[data-state="loading"]', empty: '[data-state="empty"]', refused: '[data-state="not-permitted"]', error: '[data-state="error"]' }[state] ?? '';
          await expect(page.locator(marker).first()).toBeVisible({ timeout: 15_000 });
          await expectNoSeriousViolations(page);
          await shot(page, `reports-${state}-${scheme}-${dir}`);
          await context.close();
        }
      });
    }
  }

  test('right-to-left: numbers stay in the end column and the sheet comes in from the end side', async ({ browser }) => {
    const { context, page } = await themedPage(browser, 'light', 'rtl');
    await mockReports(page);
    await page.goto(RANGE);
    const table = funnel(page).getByRole('table');
    await expect(table).toBeVisible();
    const head = await table.getByRole('columnheader').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().left));
    // the month is the first column, so it is the rightmost; the counts run to the left of it
    expect(head[0]).toBeGreaterThan(head[1] ?? 0);
    await page.locator('[data-step="enquiries"] button').first().click();
    const box = await page.getByRole('dialog').boundingBox();
    const width = page.viewportSize()?.width ?? 0;
    // the end side of a right-to-left page is the left one
    expect(box?.x ?? 99999).toBeLessThan(width / 2);
    await context.close();
  });

  test('a phone width: the controls stack, the table scrolls inside its own region and the page does not', async ({ browser }) => {
    const { context, page } = await themedPage(browser, 'light', 'ltr', { width: 390, height: 800 });
    await mockReports(page);
    await page.goto(RANGE);
    await expect(funnel(page).getByRole('table')).toBeVisible();
    const from = await page.getByLabel('From month').boundingBox();
    const to = await page.getByLabel('To month').boundingBox();
    expect((to?.y ?? 0) > (from?.y ?? 0)).toBe(true); // stacked, not side by side
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await expectNoSeriousViolations(page);
    await shot(page, 'reports-phone');
    await context.close();
  });
});
