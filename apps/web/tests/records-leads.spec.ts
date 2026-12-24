// M1-18b: the Lead screens (API name: inquiry; list, detail, Stage history tab) in a real browser: every designed
// state, the stage and outcome filters (API queries, kept in memory, never in the address), the stage lookup being
// refused, times in the Location's time zone, keyboard, privacy and axe in light, dark and right-to-left.
// Inquiries cannot be merged (no 301 for them in the API), so there is no merge test. Synthetic data only.
import AxeBuilder from '@axe-core/playwright';
import type { Page, Route } from '@playwright/test';
import { expect, mockSignedIn, test } from './fixtures';
import { lostReason, lostReasonId, stageChange } from './support/lead';
import {
  type Answer,
  contact,
  erased,
  forbidden,
  id,
  inquiry,
  json,
  list,
  mockApi,
  notFound,
  page1,
  paged,
  serverError,
  slow,
  stage,
} from './support/synthetic';

const ONE = inquiry(1);
const TWO = inquiry(2, {
  stage_id: id('stage', 2),
  outcome: 'won',
  first_touch: { ...inquiry().first_touch, source_category: 'whatsapp_ad' },
});
const DETAIL = `/leads/${ONE.id}`;
const HISTORY = `${DETAIL}/history`;
const record = json(ONE);
const CONTACT = '/v1/contacts/:id';
const REASONS = '/v1/inquiry-lost-reasons';
const SECTIONS = { name: 'Sections of this record' };

/** An answer that remembers the query of every request it saw. */
function recording(inner: Answer): Answer & { queries: string[] } {
  const queries: string[] = [];
  const answer = Object.assign(
    (route: Route) => {
      queries.push(new URL(route.request().url()).search);
      return inner(route);
    },
    { queries },
  );
  return answer;
}

/** The list API as the server would answer: `stage_id` and `outcome` narrow the rows. */
const filtered =
  (rows: ReturnType<typeof inquiry>[]): Answer =>
  (route) => {
    const q = new URL(route.request().url()).searchParams;
    const stageId = q.get('stage_id');
    const outcome = q.get('outcome');
    return page1(
      rows.filter((r) => (!stageId || r.stage_id === stageId) && (!outcome || r.outcome === outcome)),
    )(route);
  };

/** The two filter selects, found by their labels (a column header button has no listbox popup). */
const stageSelect = (page: Page) =>
  page.locator('button[aria-haspopup="listbox"]').and(page.getByRole('button', { name: /Stage$/ }));
const sourceSelect = (page: Page) =>
  page.locator('button[aria-haspopup="listbox"]').and(page.getByRole('button', { name: /Source$/ }));
/** The outcome is a row of tabs (UI1-06). */
const outcomeTab = (page: Page, name: string) => page.getByRole('tab', { name: new RegExp(`^${name}`) });
/** The stage and source selects live in the Filters panel: open it, change the draft, then Apply. */
const openFilters = (page: Page) => page.getByRole('button', { name: /^Filters/ }).click();
const applyFilters = (page: Page) => page.getByRole('button', { name: 'Apply', exact: true }).click();

const rowOf = (page: Page, n: number) =>
  page.getByRole('row').filter({ has: page.locator(`a[href="/leads/${id('inquiry', n)}"]`) });

test.describe('lead list', () => {
  test('loaded: stage link, outcome badge, source in words, Location and created date in the Location zone', async ({ page }) => {
    // 21:00 UTC on the 10th is already the 11th in Dubai
    const first = inquiry(1, { created_at: '2030-03-10T21:00:00.000Z' });
    await mockApi(page, { '/v1/inquiries': page1([first, TWO]), '/v1/inquiries/:id': record });
    await page.goto('/leads');
    await expect(page.getByRole('heading', { name: 'Leads', level: 1 })).toBeVisible();
    const link = page.locator(`a[href="/leads/${ONE.id}"]`);
    await expect(link).toHaveText('Test stage 1');
    const row = rowOf(page, 1);
    await expect(row.getByText('Open', { exact: true })).toBeVisible();
    await expect(row.getByText('Website')).toBeVisible();
    await expect(row.getByText('Test Location Marina')).toBeVisible();
    await expect(row.getByText('Mar 11, 2030')).toBeVisible();
    const second = rowOf(page, 2);
    await expect(second.getByText('Test stage 2')).toBeVisible();
    await expect(second.getByText('Won', { exact: true })).toBeVisible();
    await expect(second.getByText('WhatsApp ad')).toBeVisible();
    await expect(page.getByText('2 loaded')).toBeVisible();
    await expect(page).toHaveTitle('Leads · CRM Platform');
    await link.click();
    await expect(page).toHaveURL(new RegExp(`${ONE.id}$`));
    await expect(page.getByRole('heading', { name: 'Lead', level: 1 })).toBeVisible();
  });

  test('rows carry ids only: no contact is read per row and no id is shown', async ({ page }) => {
    const contactCalls = recording(json(contact(1)));
    await mockApi(page, { '/v1/inquiries': page1([ONE, TWO]), [CONTACT]: contactCalls });
    await page.goto('/leads');
    await expect(page.getByText('2 loaded')).toBeVisible();
    expect(contactCalls.queries).toEqual([]);
    await expect(page.getByText(ONE.id)).toHaveCount(0);
    await expect(page.getByText(ONE.contact_id)).toHaveCount(0);
  });

  test('a stage the lookup does not know says "Unknown stage", never an id', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries': page1([inquiry(1, { stage_id: id('stage', 9) })]) });
    await page.goto('/leads');
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toHaveText('Unknown stage');
    await expect(page.getByText(id('stage', 9))).toHaveCount(0);
  });

  test('a refused stages call still shows the rows, reads "Unknown stage" and drops the stage filter only', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries': page1([ONE]), '/v1/inquiry-stages': forbidden });
    await page.goto('/leads');
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toHaveText('Unknown stage');
    await openFilters(page);
    await expect(stageSelect(page)).toHaveCount(0);
    await expect(sourceSelect(page)).toBeVisible();
    await expect(outcomeTab(page, 'Open')).toBeVisible();
    await expect(page.locator('[data-state="error"]')).toHaveCount(0);
  });

  test('a failing stages call (500) does not hold the rows back: they show within seconds as "Unknown stage"', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries': page1([ONE]), '/v1/inquiry-stages': serverError });
    await page.goto('/leads');
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toHaveText('Unknown stage', { timeout: 2500 });
    await expect(page.locator('[data-state="error"]')).toHaveCount(0);
  });

  test('a refused Locations call still shows the rows (no Location name, no error)', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries': page1([ONE]), '/v1/locations': forbidden });
    await page.goto('/leads');
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toBeVisible();
    await expect(page.getByText('Test Location Marina')).toHaveCount(0);
    await expect(page.locator('[data-state="error"]')).toHaveCount(0);
  });

  test('empty: says what the place is for, no create button', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries': page1([]) });
    await page.goto('/leads');
    await expect(page.getByRole('heading', { name: 'Leads', level: 1 })).toBeVisible();
    await expect(page.locator('[data-state="empty"]')).toContainText('No leads yet');
    await expect(page.locator('[data-state="empty"]')).toContainText('Leads appear here as they come in');
    await expect(page.getByRole('main').getByRole('button', { name: /add|new|create/i })).toHaveCount(0);
  });

  test('loading: a table skeleton, then the rows', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries': slow(1000, page1([ONE])) });
    await page.goto('/leads');
    await expect(page.locator('[data-state="loading"][data-variant="table"]')).toBeVisible();
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toBeVisible();
  });

  test('error: words, the reference to quote, and a retry that works', async ({ page }) => {
    let calls = 0;
    await mockApi(page, {
      '/v1/inquiries': (route) => {
        calls += 1;
        return calls <= 3 ? serverError(route) : page1([ONE])(route);
      },
    });
    await page.goto('/leads');
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Something went wrong on our side', { timeout: 15_000 });
    await expect(alert).toContainText('corr-0001');
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toBeVisible();
  });

  test('403: the not-permitted state, no rows', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries': forbidden });
    await page.goto('/leads');
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toHaveCount(0);
  });

  test('load more: the next page is added, the cursor stays out of the address', async ({ page }) => {
    const answer = paged([[ONE], [TWO]]);
    await mockApi(page, { '/v1/inquiries': answer });
    await page.goto('/leads');
    await expect(page.getByText('1 loaded')).toBeVisible();
    await page.getByRole('button', { name: 'Load more' }).click();
    await expect(page.locator(`a[href="/leads/${TWO.id}"]`)).toBeVisible();
    await expect(page.getByText('2 loaded')).toBeVisible();
    expect(answer.calls).toEqual([null, 'cursor-1']);
    expect(page.url()).not.toContain('cursor');
  });

  test('stage filter: no `stage_id` until chosen, then `stage_id=<id>`; back to all sends none; address and storage stay clean', async ({ page }) => {
    const answer = recording(filtered([ONE, TWO]));
    await mockApi(page, { '/v1/inquiries': answer });
    await page.goto('/leads');
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toBeVisible();
    expect(answer.queries[0]).not.toContain('stage_id');
    expect(answer.queries[0]).not.toContain('outcome');
    await openFilters(page);
    await expect(stageSelect(page)).toContainText('All stages');
    await stageSelect(page).click();
    await expect(page.getByRole('option')).toHaveText(['All stages', 'Test stage 1', 'Test stage 2']);
    await page.getByRole('option', { name: 'Test stage 2' }).click();
    // a choice in the panel is only a draft: nothing is asked of the API until Apply
    expect(answer.queries.at(-1)).toBe('');
    await applyFilters(page);
    await expect(page.locator(`a[href="/leads/${TWO.id}"]`)).toBeVisible();
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toHaveCount(0);
    expect(answer.queries.at(-1)).toBe(`?stage_id=${id('stage', 2)}`);
    expect(new URL(page.url()).search).toBe('');
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage).filter((k) => k !== 'crm-locale'),
      session: Object.keys(sessionStorage),
    }));
    expect(stored).toEqual({ local: [], session: [] });
    await openFilters(page);
    await stageSelect(page).click();
    await page.getByRole('option', { name: 'All stages' }).click();
    await applyFilters(page);
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toBeVisible();
    expect(answer.queries.every((q) => q === '' || q === `?stage_id=${id('stage', 2)}`)).toBe(true);
  });

  test('outcome tabs: All, Open, Won, Lost; Won sends `outcome=won`, a count pill sits on the selected tab only, and with a stage it sends both', async ({ page }) => {
    const answer = recording(filtered([ONE, TWO]));
    await mockApi(page, { '/v1/inquiries': answer });
    await page.goto('/leads');
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toBeVisible();
    await expect(page.getByRole('tab')).toHaveText(['All2', 'Open', 'Won', 'Lost']);
    await expect(outcomeTab(page, 'All')).toHaveAttribute('aria-selected', 'true');
    await outcomeTab(page, 'Won').click();
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toHaveCount(0);
    await expect(page.locator(`a[href="/leads/${TWO.id}"]`)).toBeVisible();
    expect(answer.queries.at(-1)).toBe('?outcome=won');
    await expect(page.getByRole('tab')).toHaveText(['All', 'Open', 'Won1', 'Lost']);
    await openFilters(page);
    await stageSelect(page).click();
    await page.getByRole('option', { name: 'Test stage 2' }).click();
    await applyFilters(page);
    await expect.poll(() => answer.queries.at(-1)).toContain('outcome=won');
    expect(answer.queries.at(-1)).toContain(`stage_id=${id('stage', 2)}`);
    expect(new URL(page.url()).search).toBe('');
  });

  test('source filter sends `source_category`, Reset clears every filter and the tab, and the button counts what is applied', async ({ page }) => {
    const answer = recording(filtered([ONE, TWO]));
    await mockApi(page, { '/v1/inquiries': answer });
    await page.goto('/leads');
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toBeVisible();
    await openFilters(page);
    await sourceSelect(page).click();
    await expect(page.getByRole('option')).toHaveCount(11); // All sources + the ten API categories
    await page.getByRole('option', { name: 'WhatsApp ad' }).click();
    await applyFilters(page);
    await expect.poll(() => answer.queries.at(-1)).toBe('?source_category=whatsapp_ad');
    await expect(page.getByRole('button', { name: /^Filters/ })).toContainText('1');
    await expect(page.getByRole('region', { name: 'Filters' })).toHaveCount(0); // Apply closes the panel
    await outcomeTab(page, 'Won').click();
    await openFilters(page);
    await page.getByRole('button', { name: 'Reset', exact: true }).click();
    // the unfiltered list is already in the query cache, so Reset shows both rows again without a new request
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toBeVisible();
    await expect(page.locator(`a[href="/leads/${TWO.id}"]`)).toBeVisible();
    await expect(outcomeTab(page, 'All')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('button', { name: /^Filters/ })).not.toContainText('1');
    expect(new URL(page.url()).search).toBe('');
  });

  test('a filter with no rows says so, keeps the tabs and the Filters button so it can be undone, and never offers a create button', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries': filtered([ONE]) });
    await page.goto('/leads');
    await outcomeTab(page, 'Lost').click();
    await expect(page.locator('[data-state="empty"]')).toContainText('No leads match these filters');
    await expect(page.locator('[data-state="empty"]')).not.toContainText('No leads yet');
    await expect(page.getByRole('button', { name: /^Filters/ })).toBeVisible();
    await outcomeTab(page, 'All').click();
    await expect(page.locator(`a[href="/leads/${ONE.id}"]`)).toBeVisible();
  });

  test('keyboard: Tab reaches the row, then its checkbox, then its link; Enter on the link opens the record', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries': page1([ONE]), '/v1/inquiries/:id': record, [CONTACT]: json(contact(1)) });
    await page.goto('/leads');
    const link = page.locator(`a[href="/leads/${ONE.id}"]`);
    await expect(link).toBeVisible();
    const row = rowOf(page, 1);
    for (let i = 0; i < 40; i += 1) {
      await page.keyboard.press('Tab');
      if (await row.evaluate((el) => el === document.activeElement)) break;
    }
    await expect(row).toBeFocused();
    // UI1-10: the row has a selection checkbox before its link
    await page.keyboard.press('Tab');
    await expect(row.getByRole('checkbox', { name: 'Select row' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(link).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`${ONE.id}$`));
  });

  test('keyboard: a filter opens with Enter and a value is picked with the arrow keys', async ({ page }) => {
    const answer = recording(filtered([ONE, TWO]));
    await mockApi(page, { '/v1/inquiries': answer });
    await page.goto('/leads');
    await page.getByRole('button', { name: /^Filters/ }).focus();
    await page.keyboard.press('Enter');
    await stageSelect(page).focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Apply', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => answer.queries.at(-1)).toContain('stage_id=');
  });
});

test.describe('lead detail', () => {
  const full = inquiry(1, {
    created_at: '2030-03-10T21:00:00.000Z',
    last_activity_at: '2030-03-12T08:00:00.000Z',
  });

  test('loaded: stage, outcome, source, contact name link, Location, created and last activity in the Location zone', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries/:id': json(full), [CONTACT]: json(contact(1)) });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Lead', level: 1 })).toBeVisible();
    const main = page.getByRole('main');
    await expect(main.getByText('Test stage 1')).toBeVisible();
    await expect(main.getByText('Open', { exact: true })).toBeVisible();
    await expect(main.getByText('Website')).toBeVisible();
    await expect(main.getByRole('link', { name: 'Test Contact One' })).toHaveAttribute('href', `/contacts/${id('contact', 1)}`);
    await expect(main.getByText('Test Location Marina')).toBeVisible();
    await expect(main.getByText(/Mar 11, 2030.*01:00/)).toBeVisible();
    await expect(main.getByText(/Mar 12, 2030.*12:00/)).toBeVisible();
    await expect(page).toHaveTitle('Lead · CRM Platform'); // fixed, never data
    expect(await page.getByText(/\b(null|undefined|NaN|Invalid Date)\b/i).allInnerTexts()).toEqual([]);
  });

  test('no assignee, referrer or id is shown', async ({ page }) => {
    await mockApi(page, {
      '/v1/inquiries/:id': json(inquiry(1, { assignee_membership_id: id('contact', 9), referrer_id: id('contact', 8) })),
      [CONTACT]: json(contact(1)),
    });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Lead', level: 1 })).toBeVisible();
    await expect(page.getByText(/assignee|assigned|referr/i)).toHaveCount(0);
    for (const hidden of [id('contact', 9), id('contact', 8), ONE.id, id('stage', 1)]) {
      await expect(page.getByText(hidden)).toHaveCount(0);
    }
  });

  test('the stage reads "Unknown stage" when the stages call is refused', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries/:id': record, [CONTACT]: json(contact(1)), '/v1/inquiry-stages': forbidden });
    await page.goto(DETAIL);
    await expect(page.getByRole('main').getByText('Unknown stage')).toBeVisible();
    await expect(page.locator('[data-state="error"]')).toHaveCount(0);
  });

  test('a lost lead shows its lost reason by name and its closing date; no lost-reasons call without a reason', async ({ page }) => {
    const lost = inquiry(1, {
      outcome: 'lost',
      lost_reason_id: lostReasonId(1),
      closed_at: '2030-03-13T21:30:00.000Z',
    });
    await mockApi(page, {
      '/v1/inquiries/:id': json(lost),
      [CONTACT]: json(contact(1)),
      [REASONS]: list([lostReason(1, 'Chose another clinic')]),
    });
    await page.goto(DETAIL);
    const main = page.getByRole('main');
    await expect(main.getByText('Lost', { exact: true })).toBeVisible();
    await expect(main.getByText('Chose another clinic')).toBeVisible();
    await expect(main.getByText(/Mar 14, 2030.*01:30/)).toBeVisible();

    const calls = recording(list([]));
    await mockApi(page, { '/v1/inquiries/:id': record, [CONTACT]: json(contact(1)), [REASONS]: calls });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Lead', level: 1 })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toBeVisible(); // the name is also in the heading
    expect(calls.queries).toEqual([]);
    await expect(page.getByText(/lost reason/i)).toHaveCount(0);
  });

  test('a refused lost-reasons call reads "Unknown reason", never an id', async ({ page }) => {
    const lost = inquiry(1, { outcome: 'lost', lost_reason_id: lostReasonId(1) });
    await mockApi(page, { '/v1/inquiries/:id': json(lost), [CONTACT]: json(contact(1)), [REASONS]: forbidden });
    await page.goto(DETAIL);
    await expect(page.getByRole('main').getByText('Unknown reason')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(lostReasonId(1))).toHaveCount(0);
    await expect(page.locator('[data-state="error"]')).toHaveCount(0);
  });

  for (const [name, refused] of [
    ['403', forbidden],
    ['404', notFound],
    ['410', erased],
    ['500', serverError],
  ] as const) {
    test(`if the contact read answers ${name}, the link says "Open contact", never an id`, async ({ page }) => {
      await mockApi(page, { '/v1/inquiries/:id': record, [CONTACT]: refused });
      await page.goto(DETAIL);
      const link = page.getByRole('main').getByRole('link', { name: 'Open contact' });
      await expect(link).toHaveAttribute('href', `/contacts/${id('contact', 1)}`, { timeout: 15_000 });
      await expect(page.getByRole('main').getByText(id('contact', 1))).toHaveCount(0);
      await expect(page.locator('[data-state="error"]')).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'Lead', level: 1 })).toBeVisible();
    });
  }

  test('loading: a record skeleton in the final layout', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries/:id': slow(1000, record), [CONTACT]: json(contact(1)) });
    await page.goto(DETAIL);
    await expect(page.locator('[data-state="loading"][data-variant="record"]')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Lead', level: 1 })).toBeVisible();
  });

  test('error: words and a retry that works', async ({ page }) => {
    let calls = 0;
    await mockApi(page, {
      '/v1/inquiries/:id': (route) => {
        calls += 1;
        return calls <= 3 ? serverError(route) : record(route);
      },
      [CONTACT]: json(contact(1)),
    });
    await page.goto(DETAIL);
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Something went wrong on our side', { timeout: 15_000 });
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { name: 'Lead', level: 1 })).toBeVisible();
  });

  test('403, 404 and 410 each show their designed state and no data', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries/:id': forbidden });
    await page.goto(DETAIL);
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();

    await mockApi(page, { '/v1/inquiries/:id': notFound });
    await page.goto(`/leads/${id('inquiry', 2)}`);
    await expect(page.locator('[data-state="not-found"]')).toContainText('We could not find this record');
    await expect(page.getByText(id('inquiry', 2))).toHaveCount(0);

    await mockApi(page, { '/v1/inquiries/:id': erased });
    await page.goto(`/leads/${id('inquiry', 3)}`);
    await expect(page.locator('[data-state="erased"]')).toContainText('This record was erased');
    await expect(page.getByText('Test stage')).toHaveCount(0);
  });

  test('the section strip has Overview and Stage history, and is keyboard reachable', async ({ page }) => {
    await mockApi(page, {
      '/v1/inquiries/:id': record,
      [CONTACT]: json(contact(1)),
      '/v1/inquiries/:id/stage-history': list([stageChange(1)]),
    });
    await page.goto(DETAIL);
    const strip = page.getByRole('navigation', SECTIONS);
    await expect(strip.getByRole('link')).toHaveText(['Overview', 'Stage history']);
    await strip.getByRole('link', { name: 'Stage history' }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`${ONE.id}/history$`));
    await expect(strip.getByRole('link', { name: 'Stage history' })).toHaveAttribute('aria-current', 'page');
  });
});

test.describe('lead stage history', () => {
  const API = '/v1/inquiries/:id/stage-history';
  // the API sends the oldest first
  const moves = [
    stageChange(1, { from_stage_id: null, to_stage_id: id('stage', 1), changed_at: '2030-03-10T21:00:00.000Z' }),
    stageChange(2, {
      from_stage_id: id('stage', 1),
      to_stage_id: id('stage', 2),
      outcome: 'won',
      changed_at: '2030-03-12T08:00:00.000Z',
    }),
  ];

  test('loaded: the newest move first, stages by name, outcome, time in the Location zone', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries/:id': record, [API]: list(moves) });
    await page.goto(HISTORY);
    await expect(page.getByRole('heading', { name: 'Lead', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Stage history', level: 2 })).toBeVisible();
    const rows = page.getByRole('main').getByRole('row');
    // header row, then newest first
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(1)).toContainText('Test stage 1 to Test stage 2');
    await expect(rows.nth(1)).toContainText('Won');
    await expect(rows.nth(1)).toContainText(/Mar 12, 2030.*12:00/);
    await expect(rows.nth(2)).toContainText('Started in Test stage 1');
    await expect(rows.nth(2)).toContainText(/Mar 11, 2030.*01:00/); // 21:00 UTC on the 10th
    await expect(page).toHaveTitle('Lead · Stage history · CRM Platform');
  });

  test('a lost move shows the lost reason by name; the column is absent when no move has one', async ({ page }) => {
    const lostMove = stageChange(3, {
      from_stage_id: id('stage', 1),
      to_stage_id: id('stage', 2),
      outcome: 'lost',
      lost_reason_id: lostReasonId(1),
      changed_at: '2030-03-13T08:00:00.000Z',
    });
    await mockApi(page, {
      '/v1/inquiries/:id': record,
      [API]: list([...moves, lostMove]),
      [REASONS]: list([lostReason(1, 'Chose another clinic')]),
    });
    await page.goto(HISTORY);
    await expect(page.getByRole('main').getByText('Chose another clinic')).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Lost reason' })).toBeVisible();

    await mockApi(page, { '/v1/inquiries/:id': record, [API]: list(moves) });
    await page.goto(HISTORY);
    await expect(page.getByRole('main').getByText('Started in Test stage 1')).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Lost reason' })).toHaveCount(0);
  });

  test('stages the lookup cannot name read "Unknown stage", never an id', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries/:id': record, [API]: list(moves), '/v1/inquiry-stages': forbidden });
    await page.goto(HISTORY);
    await expect(page.getByRole('main').getByText('Unknown stage to Unknown stage')).toBeVisible();
    await expect(page.getByRole('main').getByText('Started in Unknown stage')).toBeVisible();
    await expect(page.getByText(id('stage', 1))).toHaveCount(0);
  });

  test('a failing stages call (500) does not hold the history back', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries/:id': record, [API]: list(moves), '/v1/inquiry-stages': serverError });
    await page.goto(HISTORY);
    await expect(page.getByRole('main').getByText('Started in Unknown stage')).toBeVisible({ timeout: 2500 });
  });

  test('empty: says what the place is for', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries/:id': record, [API]: list([]) });
    await page.goto(HISTORY);
    await expect(page.locator('[data-state="empty"]')).toContainText('No stage changes for this lead yet');
  });

  test('loading, then the 403, 410 and error states; the record header stays', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries/:id': record, [API]: slow(1000, list(moves)) });
    await page.goto(HISTORY);
    await expect(page.locator('[data-state="loading"][data-variant="table"]')).toBeVisible();
    await expect(page.getByRole('main').getByRole('row')).toHaveCount(3);

    for (const [refused, state] of [
      [forbidden, 'not-permitted'],
      [erased, 'erased'],
    ] as const) {
      await mockApi(page, { '/v1/inquiries/:id': record, [API]: refused });
      await page.goto(HISTORY);
      await expect(page.locator(`[data-state="${state}"]`)).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Lead', level: 1 })).toBeVisible();
    }
  });

  test('error: a retry that works', async ({ page }) => {
    let calls = 0;
    await mockApi(page, {
      '/v1/inquiries/:id': record,
      [API]: (route) => {
        calls += 1;
        return calls <= 3 ? serverError(route) : list(moves)(route);
      },
    });
    await page.goto(HISTORY);
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Something went wrong on our side', { timeout: 15_000 });
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('main').getByText('Started in Test stage 1')).toBeVisible();
  });

  test('the record itself missing (404) shows the not-found state and no history call', async ({ page }) => {
    const history = recording(list(moves));
    await mockApi(page, { '/v1/inquiries/:id': notFound, [API]: history });
    await page.goto(HISTORY);
    await expect(page.locator('[data-state="not-found"]')).toBeVisible();
    expect(history.queries).toEqual([]);
  });
});

test.describe('privacy and words', () => {
  test('addresses, titles, storage and requests hold no personal data and stay on this site', async ({ page }) => {
    const requests: string[] = [];
    page.on('request', (r) => requests.push(r.url()));
    const urls: string[] = [];
    page.on('framenavigated', (f) => {
      if (f === page.mainFrame()) urls.push(f.url());
    });
    await mockApi(page, {
      '/v1/inquiries': paged([[ONE], [TWO]]),
      '/v1/inquiries/:id': record,
      '/v1/inquiries/:id/stage-history': list([stageChange(1)]),
      [CONTACT]: json(contact(1)),
    });
    await page.goto('/leads');
    await page.getByRole('button', { name: 'Load more' }).click();
    await outcomeTab(page, 'Open').click();
    await page.locator(`a[href="/leads/${ONE.id}"]`).click();
    await expect(page.getByRole('heading', { name: 'Lead', level: 1 })).toBeVisible();
    await page.getByRole('navigation', { name: SECTIONS.name }).getByRole('link', { name: 'Stage history' }).click();
    await expect(page).toHaveURL(/\/history$/);
    for (const url of urls) {
      const { pathname, search } = new URL(url);
      expect(search).toBe('');
      expect(pathname).toMatch(/^\/(leads(\/[0-9a-f-]{36}(\/history)?)?)$/);
    }
    await expect(page).toHaveTitle('Lead · Stage history · CRM Platform');
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage).filter((k) => k !== 'crm-locale'),
      session: Object.keys(sessionStorage),
    }));
    expect(stored).toEqual({ local: [], session: [] });
    const origin = new URL(page.url()).origin;
    expect(requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:'))).toEqual([]);
  });

  test('the sidebar and strip use the generic word for Leads', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries': page1([ONE]) });
    await page.goto('/leads');
    const nav = page.getByRole('navigation', { name: 'Main' }).first();
    await expect(nav.getByRole('link', { name: 'Leads', exact: true })).toBeVisible();
    await expect(page.getByRole('main').getByText(/inquir|patients?/i)).toHaveCount(0);
  });
});

type Setup = (page: Page) => Promise<void>;
const MOVES = [
  stageChange(1, { to_stage_id: id('stage', 1) }),
  stageChange(2, { from_stage_id: id('stage', 1), to_stage_id: id('stage', 2), outcome: 'won', changed_at: '2030-03-12T08:00:00.000Z' }),
];
const A11Y: { name: string; path: string; setup: Setup }[] = [
  {
    name: 'list loaded',
    path: '/leads',
    setup: (p) => mockApi(p, { '/v1/inquiries': page1([ONE, TWO, inquiry(3, { outcome: 'lost', stage_id: id('stage', 9) })]) }),
  },
  { name: 'list empty', path: '/leads', setup: (p) => mockApi(p, { '/v1/inquiries': page1([]) }) },
  { name: 'list not permitted', path: '/leads', setup: (p) => mockApi(p, { '/v1/inquiries': forbidden }) },
  {
    name: 'detail loaded',
    path: DETAIL,
    setup: (p) =>
      mockApi(p, {
        '/v1/inquiries/:id': json(inquiry(1, { outcome: 'lost', lost_reason_id: lostReasonId(1), closed_at: '2030-03-13T08:00:00.000Z' })),
        [CONTACT]: json(contact(1)),
        [REASONS]: list([lostReason(1)]),
      }),
  },
  { name: 'detail not found', path: DETAIL, setup: (p) => mockApi(p, { '/v1/inquiries/:id': notFound }) },
  { name: 'detail erased', path: DETAIL, setup: (p) => mockApi(p, { '/v1/inquiries/:id': erased }) },
  {
    name: 'history loaded',
    path: HISTORY,
    setup: (p) => mockApi(p, { '/v1/inquiries/:id': record, '/v1/inquiries/:id/stage-history': list(MOVES) }),
  },
  {
    name: 'history empty',
    path: HISTORY,
    setup: (p) => mockApi(p, { '/v1/inquiries/:id': record, '/v1/inquiries/:id/stage-history': list([]) }),
  },
];

for (const scheme of ['light', 'dark'] as const) {
  for (const dir of ['ltr', 'rtl'] as const) {
    for (const state of A11Y) {
      test(`a11y ${scheme} ${dir}: ${state.name} has no serious or critical violations`, async ({ browser }) => {
        const context = await browser.newContext({ colorScheme: scheme });
        if (dir === 'rtl') await context.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
        await mockSignedIn(context);
        const page = await context.newPage();
        await state.setup(page);
        await page.goto(state.path, { waitUntil: 'networkidle' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
        const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
        const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
        expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`)).toEqual([]);
        await context.close();
      });
    }
  }
}

// UI1-06: the Filters panel opened, in the four looks (the loaded list above is checked without it)
for (const scheme of ['light', 'dark'] as const) {
  for (const dir of ['ltr', 'rtl'] as const) {
    test(`a11y ${scheme} ${dir}: list with the Filters panel open has no serious or critical violations`, async ({ browser }) => {
      const context = await browser.newContext({ colorScheme: scheme });
      if (dir === 'rtl') await context.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
      await mockSignedIn(context);
      const page = await context.newPage();
      await mockApi(page, { '/v1/inquiries': page1([ONE, TWO]) });
      await page.goto('/leads', { waitUntil: 'networkidle' });
      await expect(page.locator('html')).toHaveAttribute('dir', dir);
      await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
      await page.locator('button[aria-expanded="false"][aria-controls]').click();
      await expect(page.locator('section[id]')).toBeVisible();
      const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
      const serious = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
      expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(' | ')}`)).toEqual([]);
      await context.close();
    });
  }
}
