// M7-14: the further sections of /reports in a real browser against a mocked API: outcomes by Location and month, the
// referral report (a month, a table per referrer, adjustment lines, closing a month with a confirm dialog), the queues
// (cards, "at least", "not available yet", absent queues) and workflow runs. Every section loads, fails and is refused
// on its own. Every mocked answer carries a `revenue` amount somewhere: none of it may appear. Synthetic data only.
import type { Locator, Page, Route } from '@playwright/test';
import { expect, SESSION, test } from './fixtures';
import { DIRS, expectNoSeriousViolations, SCHEMES, shot, storageText, themedPage } from './support/forms';
import {
  GONE,
  mockReports,
  OUTCOMES,
  QUEUES,
  RANGE,
  REF_A,
  REF_B,
  REF_C_NAME,
  REF_MONTH,
  REF_URL,
  REVENUE,
  referralReport,
  seen,
  WORKFLOWS,
  workflowRow,
} from './support/reports';
import { forbidden, json, serverError, slow } from './support/synthetic';

const section = (page: Page, title: string): Locator =>
  page.locator('section', { has: page.getByRole('heading', { name: title, level: 2 }) }).first();
const funnel = (page: Page) => section(page, 'Funnel by month');
const outcomes = (page: Page) => section(page, 'Outcomes by month');
const referrals = (page: Page) => section(page, 'Referral report');
const queues = (page: Page) => section(page, 'Queues');
const workflows = (page: Page) => section(page, 'Workflow runs');

/** The whole page, for looking at: the app scrolls inside its frame, so the window is made tall for one picture. */
async function full(page: Page, name: string): Promise<void> {
  const dir = process.env.SHOTS_DIR;
  if (!dir) return;
  const size = page.viewportSize() ?? { width: 1280, height: 720 };
  await page.setViewportSize({ width: size.width, height: 3400 });
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${dir}/${name}.png` });
  await page.setViewportSize(size);
}

const closeButton = (page: Page) => referrals(page).getByRole('button', { name: 'Close this month' });

/** Answers the close route, keeps what the browser sent, and flips the report to closed from then on. */
async function mockClose(page: Page, answer: (route: Route) => unknown = json({ month: REF_MONTH, closed: true })) {
  const state = { closed: false, reads: 0 };
  const posts: { url: string; headers: Record<string, string> }[] = [];
  await mockReports(page, {
    '/v1/reports/referrals': (route) => {
      state.reads++;
      return json(referralReport({ closed: state.closed }))(route);
    },
  });
  await page.route(/\/v1\/reports\/referrals\/[\d-]+\/close$/, (route) => {
    posts.push({ url: route.request().url(), headers: route.request().headers() });
    if (route.request().method() === 'POST') state.closed = true;
    return answer(route);
  });
  return { state, posts };
}

/* ---- the four sections, one table of cases for the states ---- */

const SECTIONS = [
  {
    title: 'Outcomes by month',
    url: '/v1/reports/outcomes',
    ok: OUTCOMES,
    empty: { data_as_of: null, data: [] },
    emptyText: 'Nothing to show for these months',
    ready: (s: Locator) => s.getByRole('table'),
  },
  {
    title: 'Referral report',
    url: '/v1/reports/referrals',
    ok: referralReport(),
    empty: referralReport({ data: [], adjustments: [], data_as_of: null }),
    emptyText: 'Nothing to show for this month',
    ready: (s: Locator) => s.getByRole('table'),
  },
  {
    title: 'Queues',
    url: '/v1/reports/queues',
    ok: QUEUES,
    empty: { data_as_of: QUEUES.data_as_of, data: [] },
    emptyText: 'No queues to show',
    ready: (s: Locator) => s.getByRole('table'),
  },
  {
    title: 'Workflow runs',
    url: '/v1/reports/workflows',
    ok: WORKFLOWS,
    empty: { ...WORKFLOWS, data: [] },
    emptyText: 'Nothing to show for these months',
    ready: (s: Locator) => s.getByRole('table'),
  },
] as const;

test.describe('every section on its own: loading, empty, error with retry, refused', () => {
  for (const c of SECTIONS) {
    test(`${c.title}: loading is a polite status, then the content`, async ({ page }) => {
      await mockReports(page, { [c.url]: slow(1200, json(c.ok)) });
      await page.goto(REF_URL);
      const s = section(page, c.title);
      const status = s.locator('[role="status"][data-state="loading"]');
      await expect(status).toBeVisible();
      await expect(status).toHaveAttribute('aria-live', 'polite');
      await expect(status).toContainText('Loading');
      // the others are not held up
      await expect(funnel(page).getByRole('table')).toBeVisible();
      await expect(c.ready(s)).toBeVisible();
      await expect(s.locator('[data-state="loading"]')).toHaveCount(0);
    });

    test(`${c.title}: empty says so, in its own words`, async ({ page }) => {
      await mockReports(page, { [c.url]: json(c.empty) });
      await page.goto(REF_URL);
      const s = section(page, c.title);
      await expect(s.getByText(c.emptyText)).toBeVisible();
      await expect(s.locator('table')).toHaveCount(0);
      await expect(s.getByRole('alert')).toHaveCount(0);
    });

    test(`${c.title}: an error says so with a retry that reads it again; the others draw`, async ({ page }) => {
      let failing = true;
      let calls = 0;
      await mockReports(page, {
        [c.url]: (route) => {
          calls++;
          return failing ? serverError(route) : json(c.ok)(route);
        },
      });
      await page.goto(REF_URL);
      const s = section(page, c.title);
      const alert = s.getByRole('alert');
      await expect(alert).toBeVisible({ timeout: 15_000 });
      await expect(alert).toContainText('We could not load this report');
      await expect(funnel(page).getByRole('table')).toBeVisible();
      failing = false;
      const before = calls;
      await alert.getByRole('button', { name: 'Try again' }).click();
      await expect(c.ready(s)).toBeVisible();
      expect(calls).toBeGreaterThan(before);
      await expect(s.getByRole('alert')).toHaveCount(0);
    });

    test(`${c.title}: refused says so in its own place and every other section still draws`, async ({ page }) => {
      await mockReports(page, { [c.url]: forbidden });
      await page.goto(REF_URL);
      const s = section(page, c.title);
      await expect(s.getByText('You do not have access to this report')).toBeVisible();
      await expect(s.locator('table')).toHaveCount(0);
      await expect(funnel(page).getByRole('table')).toBeVisible();
      for (const other of SECTIONS.filter((o) => o.title !== c.title)) {
        await expect(other.ready(section(page, other.title))).toBeVisible();
        await expect(section(page, other.title).getByText('You do not have access')).toHaveCount(0);
      }
      await expect(page.getByRole('heading', { name: 'Reports', level: 1 })).toBeVisible();
    });
  }
});

test.describe('outcomes', () => {
  test('a real table: Location groups, a month per row, totals, and lost by why with the rule version', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    const table = outcomes(page).getByRole('table', { name: 'Leads by outcome, Location and month created' });
    await expect(table).toBeVisible();
    for (const name of ['Month created', 'Total', 'Open', 'Won', 'Lost', 'Lost: closed by staff', 'Lost: inactivity', 'Lost: automation']) {
      await expect(table.getByRole('columnheader', { name, exact: true })).toHaveAttribute('scope', 'col');
    }
    await expect(table.locator('th[scope="rowgroup"]')).toHaveText(['Test Location Marina']);
    const feb = table.getByRole('row').filter({ has: page.getByRole('rowheader', { name: /^Feb 2030/ }) });
    const mar = table.getByRole('row').filter({ has: page.getByRole('rowheader', { name: /^Mar 2030/ }) });
    const values = async (row: Locator) => (await row.locator('td').allInnerTexts()).map((x) => x.trim());
    expect(await values(feb)).toEqual(['15', '0', '9', '6', '6', '0', '0']);
    // inactivity: the number, and the rule versions behind it in words (only where there are such closes)
    expect(await values(mar)).toEqual(['20', '8', '7', '5', '2', '2\nby rule versions 1 and 2', '1']);
    await expect(feb.locator('[data-col="inactivity"]')).not.toContainText('rule version');
    await expect(mar.locator('[data-pending="true"]')).toHaveCount(1);
    await expect(feb.locator('[data-pending="true"]')).toHaveCount(0);
    await expect(outcomes(page).getByText('Data as of 2 hours ago')).toBeVisible();
    // numbers are right-aligned with tabular figures
    const cell = table.locator('td[data-col="total"]').first();
    expect(await cell.evaluate((el) => getComputedStyle(el).textAlign)).toBe('end');
    expect(await cell.evaluate((el) => getComputedStyle(el).fontVariantNumeric)).toContain('tabular-nums');
  });

  test('one rule version reads in the singular', async ({ page }) => {
    const rows = OUTCOMES.data.map((r) => ({ ...r, rule_versions: [3] }));
    await mockReports(page, { '/v1/reports/outcomes': json({ ...OUTCOMES, data: rows }) });
    await page.goto(RANGE);
    await expect(outcomes(page).getByText('by rule version 3')).toBeVisible();
  });

  test('reads with the two months of the range, and no money or Location id appears', async ({ page }) => {
    const calls = seen(json(OUTCOMES));
    await mockReports(page, { '/v1/reports/outcomes': calls });
    await page.goto(RANGE);
    await expect(outcomes(page).getByRole('table')).toBeVisible();
    expect(calls.queries[0]?.get('from')).toBe('2030-01-01');
    expect(calls.queries[0]?.get('to')).toBe('2030-03-01');
    expect([...(calls.queries[0]?.keys() ?? [])].sort()).toEqual(['from', 'to']);
    await page.getByLabel('From month').fill('2029-12');
    await expect.poll(() => calls.queries.length).toBe(2);
    expect(calls.queries[1]?.get('from')).toBe('2029-12-01');
    expect(await outcomes(page).innerText()).not.toMatch(/revenue|AED|987/i);
  });

  test('a Location the lookup does not list reads as such, never as its id', async ({ page }) => {
    const rows = [...OUTCOMES.data, { ...OUTCOMES.data[1], location_id: GONE }];
    await mockReports(page, { '/v1/reports/outcomes': json({ ...OUTCOMES, data: rows }) });
    await page.goto(RANGE);
    await expect(outcomes(page).getByRole('rowheader', { name: 'Location not listed' })).toBeVisible();
    expect(await outcomes(page).innerText()).not.toContain(GONE);
  });
});

test.describe('referral report', () => {
  test('a table per referrer with the steps split new and existing; referrers are numbered, never named by id', async ({ page }) => {
    await mockReports(page);
    await page.goto(REF_URL);
    const s = referrals(page);
    const table = s.getByRole('table', { name: 'By referrer: steps for new and existing contacts' });
    await expect(table).toBeVisible();
    await expect(table.getByRole('columnheader', { name: 'Referrer', exact: true })).toBeVisible();
    for (const step of ['Leads', 'Booked', 'Attended']) {
      await expect(table.getByRole('columnheader', { name: step, exact: true })).toHaveAttribute('colspan', '2');
    }
    await expect(table.getByRole('columnheader', { name: 'New' })).toHaveCount(3);
    await expect(table.getByRole('columnheader', { name: 'Existing' })).toHaveCount(3);
    const names = await table.locator('tbody th[scope="row"]').allInnerTexts();
    // the named referrer first, then the numbered ones, then "No referrer"
    expect(names.map((n) => n.trim())).toEqual([REF_C_NAME, 'Referrer 1', 'Referrer 2', 'No referrer']);
    const values = async (name: string) =>
      (
        await table
          .getByRole('row')
          .filter({ has: page.getByRole('rowheader', { name, exact: true }) })
          .locator('td')
          .allInnerTexts()
      ).map((x) => x.trim());
    expect(await values('Referrer 1')).toEqual(['5', '2', '3', '1', '2', '1']);
    expect(await values('No referrer')).toEqual(['9', '4', '4', '2', '1', '0']);
    // named and numbered on one screen: the note says the numbers are for this report only
    await expect(
      s.getByText('Some referrers are shown by number. These numbers are for this report only.'),
    ).toBeVisible();
    const text = await page.locator('body').innerText();
    expect(text).not.toContain(REF_A);
    expect(text).not.toContain(REF_B);
    expect(await page.content()).not.toContain(String(REVENUE));
    await full(page, 'reports-more-referral-open');
  });

  test('adjustment lines say in plain words what changed, for which referrer, from which month', async ({ page }) => {
    await mockReports(page);
    await page.goto(REF_URL);
    const s = referrals(page);
    await expect(s.getByRole('heading', { name: 'Changes from closed months', level: 3 })).toBeVisible();
    const lines = (await s.locator('li[data-delta]').allInnerTexts()).map((x) => x.trim());
    expect(lines).toEqual([
      expect.stringMatching(/^Referrer 2: [-−]1 Booked \(existing contact\), from Sep 2025$/),
      expect.stringMatching(/^Referrer 1: \+1 Leads \(new contact\), from Oct 2025$/),
    ]);
  });

  test('no adjustments, no such heading', async ({ page }) => {
    await mockReports(page, { '/v1/reports/referrals': json(referralReport({ adjustments: [] })) });
    await page.goto(REF_URL);
    await expect(referrals(page).getByRole('table')).toBeVisible();
    await expect(referrals(page).getByRole('heading', { level: 3 })).toHaveCount(0);
  });

  test('the month is the last finished month unless the address says otherwise, and it is asked for as a date', async ({ page }) => {
    const calls = seen(json(referralReport()));
    await mockReports(page, { '/v1/reports/referrals': calls });
    await page.goto(RANGE);
    await expect(referrals(page).getByRole('table')).toBeVisible();
    const now = new Date();
    const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
    expect(calls.queries[0]?.get('month')).toBe(last);
    await expect(page.getByLabel('Referral month')).toHaveValue(last.slice(0, 7));
    expect(new URL(page.url()).searchParams.has('month')).toBe(false);
  });

  test('picking a month asks for it, keeps the shared months in the address, and refuses a later month', async ({ page }) => {
    const calls = seen(json(referralReport()));
    await mockReports(page, { '/v1/reports/referrals': calls });
    await page.goto(RANGE);
    await expect(referrals(page).getByRole('table')).toBeVisible();
    await page.getByLabel('Referral month').fill('2025-08');
    await expect.poll(() => calls.queries.length).toBe(2);
    expect(calls.queries[1]?.get('month')).toBe('2025-08-01');
    const url = new URL(page.url());
    expect([...url.searchParams.keys()].sort()).toEqual(['from', 'month', 'to']);
    expect(url.searchParams.get('month')).toBe('2025-08-01');
    // changing the range keeps the month
    await page.getByLabel('From month').fill('2029-12');
    await expect.poll(() => new URL(page.url()).searchParams.get('from')).toBe('2029-12-01');
    expect(new URL(page.url()).searchParams.get('month')).toBe('2025-08-01');
    // a month after this one is not asked for
    const before = calls.queries.length;
    await page.getByLabel('Referral month').fill('2099-01');
    await expect(referrals(page).getByRole('alert').filter({ hasText: 'Choose a month up to this month.' })).toBeVisible();
    await expect(page.getByLabel('Referral month')).toHaveAttribute('aria-invalid', 'true');
    expect(calls.queries.length).toBe(before);
  });

  test('the address is rebuilt with from, to and month only: any other key is dropped on the next change', async ({ page }) => {
    await mockReports(page);
    await page.goto(`${REF_URL}&x=1&q=Test`);
    await expect(referrals(page).getByRole('table')).toBeVisible();
    await page.getByLabel('To month').fill('2030-04');
    await expect.poll(() => new URL(page.url()).searchParams.get('to')).toBe('2030-04-01');
    let keys = [...new URL(page.url()).searchParams.keys()].sort();
    expect(keys).toEqual(['from', 'month', 'to']);
    expect(page.url()).not.toMatch(/x=1|q=Test/);
    await page.goto(`${REF_URL}&x=1`);
    await page.getByLabel('Referral month').fill('2025-08');
    await expect.poll(() => new URL(page.url()).searchParams.get('month')).toBe('2025-08-01');
    keys = [...new URL(page.url()).searchParams.keys()].sort();
    expect(keys).toEqual(['from', 'month', 'to']);
  });

  test('an address with a month that is not a month is ignored', async ({ page }) => {
    const calls = seen(json(referralReport()));
    await mockReports(page, { '/v1/reports/referrals': calls });
    await page.goto(`${RANGE}&month=<b>x</b>`);
    await expect(referrals(page).getByRole('table')).toBeVisible();
    expect(calls.queries[0]?.get('month')).toMatch(/^\d{4}-\d{2}-01$/);
    await page.goto(`${RANGE}&month=2099-01-01`);
    await expect.poll(() => calls.queries.length).toBeGreaterThan(1);
    expect(calls.queries.at(-1)?.get('month')).not.toBe('2099-01-01');
  });

  test('nothing computed yet: no "data as of", and it says so', async ({ page }) => {
    await mockReports(page, { '/v1/reports/referrals': json(referralReport({ data_as_of: null })) });
    await page.goto(REF_URL);
    await expect(referrals(page).getByText('Nothing is computed yet.')).toBeVisible();
    await expect(referrals(page).locator('time')).toHaveCount(0);
  });

  test.describe('closing a month', () => {
    test('an open, finished month: a Close button; no Closed badge', async ({ page }) => {
      await mockReports(page);
      await page.goto(REF_URL);
      await expect(closeButton(page)).toBeVisible();
      await expect(referrals(page).getByText('Closed', { exact: true })).toHaveCount(0);
      await expect(referrals(page).getByText('This month is over but not closed. Closing it freezes these numbers.')).toBeVisible();
    });

    test('the month that is still running cannot be closed: no button', async ({ page }) => {
      const now = new Date();
      const current = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
      await mockReports(page);
      await page.goto(`${RANGE}&month=${current}`);
      await expect(referrals(page).getByRole('table')).toBeVisible();
      await expect(closeButton(page)).toHaveCount(0);
      await expect(referrals(page).getByText('This month is still running. It can be closed once it is over.')).toBeVisible();
    });

    test('a closed month shows a Closed badge, says it is frozen and has no button', async ({ page }) => {
      await mockReports(page, { '/v1/reports/referrals': json(referralReport({ closed: true })) });
      await page.goto(REF_URL);
      await expect(referrals(page).getByText('Closed', { exact: true })).toBeVisible();
      await expect(referrals(page).getByText('This month is closed and frozen. Later changes to it appear as lines in the next open month.')).toBeVisible();
      await expect(closeButton(page)).toHaveCount(0);
      await full(page, 'reports-more-referral-closed');
    });

    test('no button while the report is loading, failed or refused', async ({ page }) => {
      await mockReports(page, { '/v1/reports/referrals': slow(1000, json(referralReport())) });
      await page.goto(REF_URL);
      await expect(referrals(page).locator('[data-state="loading"]')).toBeVisible();
      await expect(closeButton(page)).toHaveCount(0);
      await mockReports(page, { '/v1/reports/referrals': forbidden });
      await page.goto(`${REF_URL}&x=1`);
      await expect(referrals(page).getByText('You do not have access to this report')).toBeVisible();
      await expect(closeButton(page)).toHaveCount(0);
    });

    test('the dialog explains what closing means; Cancel sends nothing and focus goes back to the button', async ({ page }) => {
      const { posts } = await mockClose(page);
      await page.goto(REF_URL);
      const button = closeButton(page);
      await button.click();
      const dialog = page.getByRole('alertdialog', { name: 'Close Nov 2025?' });
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('A closed month is frozen');
      await expect(dialog).toContainText('Later changes to it appear as lines in the next open month.');
      // a closed month cannot be reopened: the main button is the red one
      await expect(dialog.getByRole('button', { name: 'Close month' })).toHaveClass(/color-danger/);
      // Cancel has the first focus, so Enter on opening never confirms
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
      await page.waitForTimeout(300);
      await shot(page, 'reports-more-close-dialog');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(button).toBeFocused();
      expect(posts).toHaveLength(0);
      // Escape does the same
      await button.click();
      await expect(dialog).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(button).toBeFocused();
      expect(posts).toHaveLength(0);
    });

    test('Confirm sends one POST with an Idempotency-Key and the CSRF token, then reads the report again and shows Closed', async ({ page }) => {
      const { posts, state } = await mockClose(page);
      await page.goto(REF_URL);
      await closeButton(page).click();
      const dialog = page.getByRole('alertdialog');
      const before = state.reads;
      await dialog.getByRole('button', { name: 'Close month' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(referrals(page).getByText('Closed', { exact: true })).toBeVisible();
      await expect(closeButton(page)).toHaveCount(0);
      expect(posts).toHaveLength(1);
      expect(new URL(posts[0]?.url ?? '').pathname).toBe(`/v1/reports/referrals/${REF_MONTH}/close`);
      expect(posts[0]?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
      expect(posts[0]?.headers['x-csrf-token']).toBe(SESSION.csrf_token);
      expect(state.reads).toBeGreaterThan(before); // the report was read again
      await expect(page.getByText('Nov 2025 is closed')).toBeVisible(); // the toast
      // focus did not fall to the page: it is on the month field
      await expect(page.getByLabel('Referral month')).toBeFocused();
      await expect(page.locator('body')).not.toBeFocused();
    });

    test('a month someone else already closed says so', async ({ page }) => {
      await mockClose(page, json({ month: REF_MONTH, closed: false }));
      await page.goto(REF_URL);
      await closeButton(page).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Close month' }).click();
      await expect(page.getByText('Nov 2025 was already closed')).toBeVisible();
      await expect(referrals(page).getByText('Closed', { exact: true })).toBeVisible();
    });

    test('a refusal (no permission) is shown in the dialog, the month stays open and Cancel still works', async ({ page }) => {
      const { posts } = await mockClose(page, forbidden);
      await page.goto(REF_URL);
      await closeButton(page).click();
      const dialog = page.getByRole('alertdialog');
      await dialog.getByRole('button', { name: 'Close month' }).click();
      await expect(dialog.getByRole('alert')).toBeVisible();
      await expect(dialog.getByRole('alert')).toContainText(/access|permission/i);
      await expect(dialog.getByText('Ask a manager who can close reports.')).toBeVisible();
      await expect(dialog.getByRole('alert')).toBeFocused();
      expect(posts).toHaveLength(1);
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(closeButton(page)).toBeVisible();
      await expect(referrals(page).getByText('Closed', { exact: true })).toHaveCount(0);
    });

    test('the month is not finished (400 from the server): the reason is shown and the month stays open', async ({ page }) => {
      await mockClose(page, (route) =>
        route.fulfill({
          status: 400,
          contentType: 'application/problem+json',
          body: JSON.stringify({ type: 'about:blank', title: 'Only a finished month can be closed', status: 400, code: 'bad_request' }),
        }),
      );
      await page.goto(REF_URL);
      await closeButton(page).click();
      const dialog = page.getByRole('alertdialog');
      await dialog.getByRole('button', { name: 'Close month' }).click();
      await expect(dialog.getByRole('alert')).toBeVisible();
      await expect(closeButton(page)).toBeVisible();
    });
  });
});

test.describe('queues', () => {
  const row = (page: Page, key: string) => queues(page).locator(`tr[data-queue="${key}"]`);
  const cell = (page: Page, key: string, col: string) => row(page, key).locator(`td[data-col="${col}"]`);

  test('a compact table: Queue, Waiting, Oldest, Open, under three small headings', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    const table = queues(page).getByRole('table', { name: 'Queues, how many are waiting and how long the oldest has waited' });
    await expect(table).toBeVisible();
    for (const name of ['Queue', 'Waiting', 'Oldest', 'Open']) {
      await expect(table.getByRole('columnheader', { name, exact: true })).toHaveAttribute('scope', 'col');
    }
    // only the groups that have a queue in the answer, in a fixed order
    await expect(table.locator('th[scope="rowgroup"]')).toHaveText(['Unite sync', 'Leads and conversations', 'Admin and failed work']);
    await expect(table.locator('tr[data-queue]')).toHaveCount(5);
    // the sync queues use the Needs attention screen's own tab words
    await expect(row(page, 'needs_attention').getByRole('rowheader')).toHaveText('Needs a decision');
    await expect(row(page, 'missing').getByRole('rowheader')).toHaveText('Missing in Unite');
    await expect(queues(page).getByText(/Data as of \d+ minutes? ago/)).toBeVisible();
  });

  test('count, how old, and a link only where a list exists; the link opens its own tab', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    await expect(cell(page, 'needs_attention', 'waiting')).toHaveText('4');
    await expect(cell(page, 'needs_attention', 'oldest')).toHaveText('3 days ago');
    const link = row(page, 'needs_attention').getByRole('link', { name: 'Open the list: Needs a decision' });
    await expect(link).toHaveText('Open the list');
    await expect(link).toHaveAttribute('href', '/integrations/attention?tab=decision');
    await expect(row(page, 'missing').getByRole('link')).toHaveAttribute('href', '/integrations/attention?tab=missing');
    // the leads that need attention open the Needs attention page on its leads tab with both lists (M16-07)
    await expect(row(page, 'lead_attention').getByRole('link')).toHaveAttribute('href', '/integrations/attention?tab=leads');
    // the other queues have no list screen yet: no link
    for (const key of ['unresolved_identity', 'import_review']) {
      await expect(row(page, key).getByRole('link')).toHaveCount(0);
    }
    await expect(cell(page, 'unresolved_identity', 'oldest')).toHaveText('2 hours ago');
    await expect(queues(page).getByRole('link')).toHaveCount(3);
  });

  test('every sync queue opens the Needs attention tab that holds it', async ({ page }) => {
    const keys = ['needs_attention', 'missing', 'possible_rebooking', 'sync_other'];
    await mockReports(page, {
      '/v1/reports/queues': json({
        ...QUEUES,
        data: keys.map((key) => ({ key, status: 'ok', count: 2, capped: false, oldest_at: null, path: null })),
      }),
    });
    await page.goto(RANGE);
    const hrefs = await Promise.all(keys.map((k) => row(page, k).getByRole('link').getAttribute('href')));
    expect(hrefs).toEqual([
      '/integrations/attention?tab=decision',
      '/integrations/attention?tab=missing',
      '/integrations/attention?tab=rebooking',
      '/integrations/attention',
    ]);
  });

  test('the record word on a row is the tenant\'s own: "Leads that need attention"', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    await expect(row(page, 'lead_attention').getByRole('rowheader')).toHaveText('Leads that need attention');
    await expect(queues(page).locator('th[scope="rowgroup"]').nth(1)).toHaveText('Leads and conversations');
  });

  test('a capped count says "at least"; a real zero is a zero with no age', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    await expect(cell(page, 'missing', 'waiting')).toHaveText('At least 100');
    await expect(cell(page, 'lead_attention', 'waiting')).toHaveText('0');
    await expect(cell(page, 'lead_attention', 'oldest')).not.toContainText('ago');
  });

  test('a queue that is not available yet is muted words, not a number', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    const waiting = cell(page, 'import_review', 'waiting');
    await expect(waiting).toHaveText('Not available yet');
    // quiet text, not a stat-number: no bigger than the body text and muted
    const size = await waiting.locator('span').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(size).toBeLessThanOrEqual(16);
    await expect(row(page, 'import_review').getByRole('link')).toHaveCount(0);
    await expect(cell(page, 'import_review', 'oldest')).not.toContainText('ago');
  });

  test('a queue the answer leaves out is not on the page: no row, no zero, no word about it', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    const text = await queues(page).innerText();
    for (const absent of ['Failed work for the clinic', 'Failed work for an administrator', 'Form answers with no matching field', 'Other items', 'Possible rebooking']) {
      expect(text).not.toContain(absent);
    }
    expect(text).not.toMatch(/hidden|restricted|permission|not allowed/i);
  });

  test('every queue the answer can hold has words of its own; a queue this version does not know is left out', async ({ page }) => {
    const keys = ['needs_attention', 'missing', 'possible_rebooking', 'sync_other', 'lead_attention', 'unmapped_answers', 'unresolved_identity', 'dead_clinic_needs_attention', 'dead_tenant_admin', 'import_review', 'brand_new_queue'];
    await mockReports(page, {
      '/v1/reports/queues': json({
        ...QUEUES,
        data: keys.map((key) => ({ key, status: 'ok', count: 1, capped: false, oldest_at: null, path: null })),
      }),
    });
    await page.goto(RANGE);
    const table = queues(page).getByRole('table');
    await expect(table.locator('tr[data-queue]')).toHaveCount(10);
    const text = await table.innerText();
    expect(text).not.toMatch(/[a-z]+_[a-z_]+/); // no code
    expect(text).not.toContain('Another queue');
    await expect(table).toContainText('Failed work for an administrator');
    await full(page, 'reports-more-queues-all');
  });

  test('a queue with only a queue this version does not know is empty, not a zero', async ({ page }) => {
    await mockReports(page, {
      '/v1/reports/queues': json({ ...QUEUES, data: [{ key: 'brand_new_queue', status: 'ok', count: 3, capped: false, oldest_at: null, path: null }] }),
    });
    await page.goto(RANGE);
    await expect(queues(page).getByText('No queues to show')).toBeVisible();
  });

  test('an unknown status is "not available", never a zero', async ({ page }) => {
    await mockReports(page, {
      '/v1/reports/queues': json({ ...QUEUES, data: [{ key: 'missing', status: 'later', count: 0, capped: false, oldest_at: null, path: null }] }),
    });
    await page.goto(RANGE);
    await expect(cell(page, 'missing', 'waiting')).toHaveText('Not available yet');
  });

  test('reads with no query at all', async ({ page }) => {
    const calls = seen(json(QUEUES));
    await mockReports(page, { '/v1/reports/queues': calls });
    await page.goto(RANGE);
    await expect(queues(page).getByRole('table')).toBeVisible();
    expect([...(calls.queries[0]?.keys() ?? [])]).toEqual([]);
  });

  test('the link opens the Needs attention screen on that tab, and the address holds only the tab id', async ({ page }) => {
    await mockReports(page, { '/v1/integrations/unite/attention': json({ data: [], next_cursor: null }) });
    await page.goto(RANGE);
    await row(page, 'missing').getByRole('link').click();
    await expect(page).toHaveURL(/\/integrations\/attention\?tab=missing$/);
    await expect(page.getByRole('tab', { name: /^Missing in Unite/ })).toHaveAttribute('aria-selected', 'true');
  });
});

test.describe('workflow runs', () => {
  test('a table by workflow: month, version, state, reason, who started it, runs; chain depth is added up', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    const table = workflows(page).getByRole('table', { name: 'Runs by workflow, month, state, reason and who started them' });
    await expect(table).toBeVisible();
    for (const name of ['Month', 'Version', 'State', 'Reason', 'Started by', 'Runs']) {
      await expect(table.getByRole('columnheader', { name, exact: true })).toHaveAttribute('scope', 'col');
    }
    // the named workflow first, then the one with no name, numbered
    await expect(table.locator('th[scope="rowgroup"]')).toHaveText(['Test reminder flow', 'Workflow 1']);
    // a row is found by its runs cell: the runs are distinct in the mock
    const row = (runs: string) =>
      table.getByRole('row').filter({ has: page.getByRole('cell', { name: runs, exact: true }) });
    const cells = async (r: Locator) => (await r.first().locator('th[scope="row"], td').allInnerTexts()).map((x) => x.trim());
    expect(await cells(row('12'))).toEqual(['Feb 2030', '1', 'Completed', 'No reason recorded', 'Automation', '12']);
    // 40 runs + 2 at chain depth 1 read the same, so they are one line of 42
    expect(await cells(row('42'))).toEqual(['Mar 2030', '2', 'Completed', 'No reason recorded', 'Automation', '42']);
    await expect(table.getByRole('cell', { name: '40', exact: true })).toHaveCount(0);
    expect(await cells(row('3'))).toEqual(['Mar 2030', '2', 'Stopped early', 'A new version was published', 'Staff', '3']);
    expect(await cells(row('5'))).toEqual(['Mar 2030', '2', 'Waiting', 'No reason recorded', 'Integration', '5']);
    const text = await workflows(page).innerText();
    expect(text).not.toContain(WORKFLOWS.data[0]?.workflow_id);
    expect(text).not.toMatch(/cancelled_by_publish|chain_depth/);
    await expect(workflows(page).getByText(/Data as of \d+ minutes? ago/)).toBeVisible();
    await full(page, 'reports-more-workflows');
  });

  test('a note when later months are cut', async ({ page }) => {
    await mockReports(page, { '/v1/reports/workflows': json({ ...WORKFLOWS, truncated: true }) });
    await page.goto(RANGE);
    await expect(workflows(page).locator('[data-note="truncated"]')).toContainText('Later months are cut.');
    await expect(workflows(page).getByRole('table')).toBeVisible();
    await mockReports(page);
    await page.goto(`${RANGE}&y=1`);
    await expect(workflows(page).getByRole('table')).toBeVisible();
    await expect(workflows(page).locator('[data-note="truncated"]')).toHaveCount(0);
  });

  test('a note when the range starts before the months that are kept', async ({ page }) => {
    await mockReports(page, { '/v1/reports/workflows': json({ ...WORKFLOWS, retained_from: '2030-02-01' }) });
    await page.goto(RANGE); // from January
    await expect(workflows(page).locator('[data-note="retained"]')).toContainText('Run facts are kept for 13 months.');
    await mockReports(page, { '/v1/reports/workflows': json({ ...WORKFLOWS, retained_from: '2030-01-01' }) });
    await page.goto(`${RANGE}&y=1`);
    await expect(workflows(page).getByRole('table')).toBeVisible();
    await expect(workflows(page).locator('[data-note="retained"]')).toHaveCount(0);
  });

  test('a state, reason or origin this version does not know reads neutrally, never as its code', async ({ page }) => {
    await mockReports(page, {
      '/v1/reports/workflows': json({ ...WORKFLOWS, data: [workflowRow({ state: 'zz_state', reason: 'zz_reason', origin: 'zz_origin' })] }),
    });
    await page.goto(RANGE);
    const table = workflows(page).getByRole('table');
    await expect(table).toContainText('Other state');
    await expect(table).toContainText('Other reason');
    await expect(table).toContainText('Other');
    expect(await table.innerText()).not.toMatch(/zz_/);
  });

  test('reads with the range of the page', async ({ page }) => {
    const calls = seen(json(WORKFLOWS));
    await mockReports(page, { '/v1/reports/workflows': calls });
    await page.goto(RANGE);
    await expect(workflows(page).getByRole('table')).toBeVisible();
    expect(calls.queries[0]?.get('from')).toBe('2030-01-01');
    expect(calls.queries[0]?.get('to')).toBe('2030-03-01');
  });
});

test.describe('privacy and money', () => {
  test('no money, no revenue key and no id anywhere; the address holds dates only; nothing is stored', async ({ page }) => {
    const requests: string[] = [];
    page.on('request', (r) => {
      if (new URL(r.url()).pathname.startsWith('/v1/reports')) requests.push(new URL(r.url()).search);
    });
    await mockReports(page);
    await page.goto(REF_URL);
    for (const s of [outcomes(page), referrals(page), queues(page), workflows(page)]) {
      await expect(s).toBeVisible();
    }
    await expect(referrals(page).getByRole('table')).toBeVisible();
    await expect(workflows(page).getByRole('table')).toBeVisible();
    const body = await page.locator('body').innerText();
    expect(body).not.toMatch(/revenue|AED|987|\$|₹|income|billed|invoice/i);
    expect(await page.content()).not.toContain(String(REVENUE));
    await expect(page.getByRole('columnheader', { name: /revenue|amount|income|price/i })).toHaveCount(0);
    expect(await page.title()).not.toMatch(/Marina|Referrer|\d{4}-\d{2}/);
    const stored = await storageText(page);
    expect(stored).not.toMatch(/Marina|Referrer|Test reminder|reports/i);
    for (const search of requests) expect(search).toMatch(/^(\?[a-z_]+=[\w:.-]+(&[a-z_]+=[\w:.-]+)*)?$/);
    const url = new URL(page.url());
    expect([...url.searchParams.keys()].sort()).toEqual(['from', 'month', 'to']);
    expect(page.url()).not.toMatch(/Marina|Test reminder|Referrer/);
  });
});

test.describe('keyboard', () => {
  test('Tab reaches the month, the Close button, the dialog and the queue link; Enter and Escape work; focus returns', async ({ page }) => {
    await mockClose(page);
    await page.goto(REF_URL);
    await expect(referrals(page).getByRole('table')).toBeVisible();
    // the month field has several stops of its own (month, year, the picker): Tab on until the button
    await page.getByLabel('Referral month').focus();
    let reached = false;
    for (let i = 0; i < 8 && !reached; i++) {
      await page.keyboard.press('Tab');
      reached = await closeButton(page).evaluate((el) => el === document.activeElement);
    }
    expect(reached, 'the Close button is reachable with Tab alone').toBe(true);
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    // Tab stays in the dialog
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => !!document.activeElement?.closest('[role="alertdialog"]'))).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(closeButton(page)).toBeFocused();
    // the keyboard confirms too
    await page.keyboard.press('Space');
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('button', { name: 'Close month' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(referrals(page).getByText('Closed', { exact: true })).toBeVisible();
  });

  test('the scroll regions of the new tables take focus; the queue link is reachable by Tab', async ({ page }) => {
    await mockReports(page);
    await page.goto(RANGE);
    for (const s of [outcomes(page), queues(page), workflows(page)]) {
      const region = s.locator('section[aria-label]');
      await expect(region).toHaveAttribute('tabindex', '0');
      await region.focus();
      await expect(region).toBeFocused();
    }
    const link = queues(page).getByRole('link').first();
    await link.focus();
    await expect(link).toBeFocused();
    // a visible focus ring
    expect(await link.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
  });
});

test.describe('light, dark and right-to-left', () => {
  for (const scheme of SCHEMES) {
    for (const dir of DIRS) {
      test(`axe ${scheme} ${dir}: every section, and the close dialog`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        await mockReports(page);
        await page.goto(REF_URL);
        for (const s of [outcomes(page), referrals(page), workflows(page)]) await expect(s.getByRole('table')).toBeVisible();
        await expect(queues(page).getByRole('table')).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.dir)).toBe(dir);
        await expectNoSeriousViolations(page);
        await full(page, `reports-more-${scheme}-${dir}`);
        await closeButton(page).click();
        await expect(page.getByRole('alertdialog')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `reports-more-dialog-${scheme}-${dir}`);
        await context.close();
      });

      test(`axe ${scheme} ${dir}: loading, empty, error and refused in the new sections`, async ({ browser }) => {
        const all = (answer: (route: Route) => unknown) =>
          Object.fromEntries(SECTIONS.map((c) => [c.url, answer])) as Record<string, (route: Route) => unknown>;
        const states: [string, string, Record<string, (route: Route) => unknown>][] = [
          ['loading', '[data-state="loading"]', Object.fromEntries(SECTIONS.map((c) => [c.url, slow(4000, json(c.ok))]))],
          ['empty', '[data-state="empty"]', Object.fromEntries(SECTIONS.map((c) => [c.url, json(c.empty)]))],
          ['refused', '[data-state="not-permitted"]', all(forbidden)],
          ['error', '[data-state="error"]', all(serverError)],
        ];
        for (const [state, marker, over] of states) {
          const { context, page } = await themedPage(browser, scheme, dir);
          await mockReports(page, over as never);
          await page.goto(REF_URL);
          await expect(section(page, 'Workflow runs').locator(marker).first()).toBeVisible({ timeout: 20_000 });
          await expect(section(page, 'Queues').locator(marker).first()).toBeVisible({ timeout: 20_000 });
          await expectNoSeriousViolations(page);
          await full(page, `reports-more-${state}-${scheme}-${dir}`);
          await context.close();
        }
      });
    }
  }

  test('right-to-left: month names, numbers and number lists inside a sentence keep their own direction (bdi)', async ({ browser }) => {
    const { context, page } = await themedPage(browser, 'light', 'rtl');
    await mockReports(page);
    await page.goto(REF_URL);
    await expect(referrals(page).getByRole('table')).toBeVisible();
    await expect(outcomes(page).getByRole('table')).toBeVisible();
    // the rule versions in "by rule versions 1 and 2"
    const versions = outcomes(page).locator('td[data-col="inactivity"] bdi');
    await expect(versions).toHaveCount(1);
    // each adjustment line isolates the referrer, the change and the month
    const lines = referrals(page).locator('li[data-delta]');
    await expect(lines).toHaveCount(2);
    for (let i = 0; i < 2; i++) await expect(lines.nth(i).locator('bdi')).toHaveCount(3);
    expect(await versions.evaluate((el) => getComputedStyle(el).unicodeBidi)).toBe('isolate');
    expect(await lines.first().locator('bdi').last().evaluate((el) => getComputedStyle(el).unicodeBidi)).toBe('isolate');
    await context.close();
  });

  test('right-to-left: the referrer column is on the right, the counts run to its left, numbers stay at the end', async ({ browser }) => {
    const { context, page } = await themedPage(browser, 'light', 'rtl');
    await mockReports(page);
    await page.goto(REF_URL);
    const table = referrals(page).getByRole('table');
    await expect(table).toBeVisible();
    const first = await table.locator('thead tr:first-child th').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().left));
    expect(first[0]).toBeGreaterThan(first[1] ?? 0);
    const cell = table.locator('td[data-step="enquiries"]').first();
    expect(await cell.evaluate((el) => getComputedStyle(el).textAlign)).toBe('end');
    await context.close();
  });

  test('a phone width: sections stack, tables scroll in their own region, the page does not', async ({ browser }) => {
    const { context, page } = await themedPage(browser, 'light', 'ltr', { width: 390, height: 800 });
    await mockReports(page);
    await page.goto(REF_URL);
    await expect(referrals(page).getByRole('table')).toBeVisible();
    await expect(queues(page).getByRole('table')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await expectNoSeriousViolations(page);
    await full(page, 'reports-more-phone');
    await context.close();
  });
});
