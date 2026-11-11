// M1-18b: the Deal screens (list, detail, Parties and Linked records tabs) in a real browser: every designed state,
// the outcome filter (an API query, kept in memory, never in the address), amounts as money with the revenue
// columns left out when the API omits them, times in the Location's time zone, keyboard, privacy and axe in
// light, dark and right-to-left. Deals cannot be merged (no 301 for them in the API) and the Deal reads do not
// document a 410, so there is no merge test and no 410 test for the Deal itself. Synthetic data only.
import AxeBuilder from '@axe-core/playwright';
import type { Page, Route } from '@playwright/test';
import { expect, mockSignedIn, test } from './fixtures';
import { companyParty, contactParty, subjectLink } from './support/deal';
import {
  type Answer,
  contact,
  deal,
  erased,
  forbidden,
  id,
  json,
  list,
  mockApi,
  notFound,
  page1,
  paged,
  serverError,
  slow,
} from './support/synthetic';

const ONE = deal(1);
const TWO = deal(2, { outcome: 'won', amount_minor: 1234500, currency: 'AED', created_at: '2030-03-10T21:00:00.000Z' });
const DETAIL = `/deals/${ONE.id}`;
const record = json(ONE);
const CONTACT = '/v1/contacts/:id';
const PARTIES = '/v1/deals/:id/parties';
const SUBJECTS = '/v1/deals/:id/subjects';
const SECTIONS = { name: 'Sections of this record' };

/** A Deal as the API sends it to a caller who may not read revenue: no amount, no currency. */
const withoutRevenue = (n: number, over: Partial<ReturnType<typeof deal>> = {}) => {
  const { amount_minor: _amount, currency: _currency, ...rest } = deal(n, over);
  return rest;
};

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

/** The list API as the server would answer: `outcome` narrows the rows. */
const byOutcome =
  (rows: ReturnType<typeof deal>[]): Answer =>
  (route) => {
    const outcome = new URL(route.request().url()).searchParams.get('outcome');
    return page1(outcome ? rows.filter((r) => r.outcome === outcome) : rows)(route);
  };

const outcomeSelect = (page: Page) => page.getByRole('main').locator('button[aria-haspopup="listbox"]');
const link = (page: Page, n: number) => page.locator(`a[href="/deals/${id('deal', n)}"]`);

test.describe('deal list', () => {
  test('loaded: amount link, outcome badge, Location and created date in the Location zone', async ({ page }) => {
    await mockApi(page, { '/v1/deals': page1([ONE, TWO]), '/v1/deals/:id': record });
    await page.goto('/deals');
    await expect(page.getByRole('heading', { name: 'Deals', level: 1 })).toBeVisible();
    // the created date starts the row and is the link; the amount is the last column, and is in the link's name
    await expect(link(page, 1)).toHaveText('Mar 2, 2030');
    await expect(link(page, 2)).toHaveAttribute('aria-label', /^Deal, AED\s?12,345\.00, created Mar 11, 2030, Test Location Marina$/);
    await expect(page.getByRole('row').filter({ has: link(page, 1) }).getByText(/AED\s?2,500\.00/)).toBeVisible();
    const row = page.getByRole('row').filter({ has: link(page, 2) });
    await expect(row.getByText(/AED\s?12,345\.00/)).toBeVisible();
    await expect(row.getByText('Won', { exact: true })).toBeVisible();
    await expect(row.getByText('Test Location Marina')).toBeVisible();
    await expect(row.getByText('Mar 11, 2030', { exact: true })).toBeVisible(); // 21:00 UTC on the 10th is the 11th in Dubai
    await expect(page.getByRole('row').filter({ has: link(page, 1) }).getByText('Open', { exact: true })).toBeVisible();
    await expect(page.getByText('2 loaded')).toBeVisible();
    await expect(page).toHaveTitle('Deals · Clinic CRM');
    await link(page, 1).click();
    await expect(page).toHaveURL(new RegExp(`${ONE.id}$`));
    await expect(page.getByRole('heading', { name: /AED\s?2,500\.00/, level: 1 })).toBeVisible();
  });

  test('the amount is the last column, right-aligned with tabular numbers; the first column starts the row', async ({ page }) => {
    await mockApi(page, { '/v1/deals': page1([ONE]) });
    await page.goto('/deals');
    const cells = page.getByRole('row').filter({ has: link(page, 1) }).getByRole('cell');
    await expect(cells.first()).toHaveCSS('text-align', 'start');
    await expect(cells.last()).toHaveCSS('text-align', 'end');
    await expect(cells.last()).toHaveCSS('font-variant-numeric', /tabular-nums/);
    await expect(link(page, 1)).toHaveCSS('font-variant-numeric', /tabular-nums/);
  });

  test('revenue omitted by the API: no Amount column, no 0, the row still links to the deal', async ({ page }) => {
    await mockApi(page, { '/v1/deals': page1([withoutRevenue(1), withoutRevenue(2)]) });
    await page.goto('/deals');
    await expect(link(page, 1)).toHaveText('Mar 2, 2030');
    await expect(link(page, 1)).toHaveAttribute('aria-label', 'Deal, created Mar 2, 2030, Test Location Marina');
    await expect(page.getByRole('columnheader', { name: 'Amount' })).toHaveCount(0);
    await expect(page.getByText(/\b0\.00\b|AED|undefined|NaN/)).toHaveCount(0);
  });

  test('empty: says what the place is for, no create button', async ({ page }) => {
    await mockApi(page, { '/v1/deals': page1([]) });
    await page.goto('/deals');
    await expect(page.getByRole('heading', { name: 'Deals', level: 1 })).toBeVisible();
    await expect(page.locator('[data-state="empty"]')).toContainText('No deals yet');
    await expect(page.locator('[data-state="empty"]')).toContainText('open from a lead');
    await expect(page.getByRole('main').getByRole('button', { name: /add|new|create/i })).toHaveCount(0);
  });

  test('loading: a table skeleton, then the rows', async ({ page }) => {
    await mockApi(page, { '/v1/deals': slow(1000, page1([ONE])) });
    await page.goto('/deals');
    await expect(page.locator('[data-state="loading"][data-variant="table"]')).toBeVisible();
    await expect(link(page, 1)).toBeVisible();
  });

  test('error: words, the reference to quote, and a retry that works', async ({ page }) => {
    let calls = 0;
    await mockApi(page, {
      '/v1/deals': (route) => {
        calls += 1;
        return calls <= 3 ? serverError(route) : page1([ONE])(route);
      },
    });
    await page.goto('/deals');
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Something went wrong on our side', { timeout: 15_000 });
    await expect(alert).toContainText('corr-0001');
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(link(page, 1)).toBeVisible();
  });

  test('403: the not-permitted state, no rows', async ({ page }) => {
    await mockApi(page, { '/v1/deals': forbidden });
    await page.goto('/deals');
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(link(page, 1)).toHaveCount(0);
  });

  test('a refused Locations call still shows the rows (no Location name, no error)', async ({ page }) => {
    await mockApi(page, { '/v1/deals': page1([ONE]), '/v1/locations': forbidden });
    await page.goto('/deals');
    await expect(link(page, 1)).toBeVisible();
    await expect(page.getByText('Test Location Marina')).toHaveCount(0);
    await expect(page.locator('[data-state="error"]')).toHaveCount(0);
  });

  test('load more: the next page is added, the cursor stays out of the address', async ({ page }) => {
    const answer = paged([[ONE], [TWO]]);
    await mockApi(page, { '/v1/deals': answer });
    await page.goto('/deals');
    await expect(page.getByText('1 loaded')).toBeVisible();
    await page.getByRole('button', { name: 'Load more' }).click();
    await expect(link(page, 2)).toBeVisible();
    await expect(page.getByText('2 loaded')).toBeVisible();
    expect(answer.calls).toEqual([null, 'cursor-1']);
    expect(page.url()).not.toContain('cursor');
  });

  test('outcome filter: no `outcome` until chosen, then `outcome=won`; back to all sends none; address and storage stay clean', async ({ page }) => {
    const answer = recording(byOutcome([ONE, TWO]));
    await mockApi(page, { '/v1/deals': answer });
    await page.goto('/deals');
    await expect(link(page, 1)).toBeVisible();
    expect(answer.queries[0]).not.toContain('outcome');
    await expect(outcomeSelect(page)).toContainText('All outcomes');
    await outcomeSelect(page).click();
    await expect(page.getByRole('option')).toHaveText(['All outcomes', 'Open', 'Won', 'Lost']);
    await page.getByRole('option', { name: 'Won' }).click();
    await expect(link(page, 2)).toBeVisible();
    await expect(link(page, 1)).toHaveCount(0);
    expect(answer.queries.at(-1)).toBe('?outcome=won');
    expect(new URL(page.url()).search).toBe('');
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage).filter((k) => k !== 'crm-locale'),
      session: Object.keys(sessionStorage),
    }));
    expect(stored).toEqual({ local: [], session: [] });
    await outcomeSelect(page).click();
    await page.getByRole('option', { name: 'All outcomes' }).click();
    await expect(link(page, 1)).toBeVisible();
    expect(answer.queries.every((q) => q === '' || q === '?outcome=won')).toBe(true);
  });

  test('an outcome with no rows says so and keeps the filter so it can be undone', async ({ page }) => {
    await mockApi(page, { '/v1/deals': byOutcome([ONE]) });
    await page.goto('/deals');
    await outcomeSelect(page).click();
    await page.getByRole('option', { name: 'Lost' }).click();
    await expect(page.locator('[data-state="empty"]')).toContainText('No lost deals');
    await expect(page.locator('[data-state="empty"]')).not.toContainText('No deals yet');
    await expect(outcomeSelect(page)).toBeVisible();
    await outcomeSelect(page).click();
    await page.getByRole('option', { name: 'All outcomes' }).click();
    await expect(link(page, 1)).toBeVisible();
  });

  test('keyboard: Tab reaches the row, then its link; Enter on the link opens the record', async ({ page }) => {
    await mockApi(page, { '/v1/deals': page1([ONE]), '/v1/deals/:id': record, [CONTACT]: json(contact(1)) });
    await page.goto('/deals');
    await expect(link(page, 1)).toBeVisible();
    const row = page.getByRole('row').filter({ has: link(page, 1) });
    for (let i = 0; i < 40; i += 1) {
      await page.keyboard.press('Tab');
      if (await row.evaluate((el) => el === document.activeElement)) break;
    }
    await expect(row).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(link(page, 1)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`${ONE.id}$`));
  });

  test('keyboard: the outcome filter opens with Enter and a value is picked with the arrow keys', async ({ page }) => {
    const answer = recording(byOutcome([ONE, TWO]));
    await mockApi(page, { '/v1/deals': answer });
    await page.goto('/deals');
    await outcomeSelect(page).focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect.poll(() => answer.queries.at(-1)).toContain('outcome=');
  });
});

test.describe('deal detail', () => {
  const full = deal(1, {
    inquiry_id: id('inquiry', 1),
    created_at: '2030-03-10T21:00:00.000Z',
    updated_at: '2030-03-12T08:00:00.000Z',
  });

  test('loaded: amount, outcome, contact name link, lead link, Location, created and updated in the Location zone', async ({ page }) => {
    await mockApi(page, { '/v1/deals/:id': json(full), [CONTACT]: json(contact(1)) });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: /AED\s?2,500\.00/, level: 1 })).toBeVisible();
    const main = page.getByRole('main');
    await expect(main.getByText(/AED\s?2,500\.00/)).toBeVisible();
    await expect(main.getByText('Open', { exact: true })).toBeVisible();
    await expect(main.getByRole('link', { name: 'Test Contact One' })).toHaveAttribute('href', `/contacts/${id('contact', 1)}`);
    await expect(main.getByRole('link', { name: 'Open lead' })).toHaveAttribute('href', `/leads/${id('inquiry', 1)}`);
    await expect(main.getByText('Test Location Marina')).toBeVisible();
    await expect(main.getByText(/Mar 11, 2030.*01:00/)).toBeVisible();
    await expect(main.getByText(/Mar 12, 2030.*12:00/)).toBeVisible();
    await expect(page).toHaveTitle('Deal · Clinic CRM');
    expect(await page.getByText(/\b(null|undefined|NaN|Invalid Date)\b/i).allInnerTexts()).toEqual([]);
  });

  test('a lost deal shows its lost reason as words and its closing date', async ({ page }) => {
    const lost = deal(1, { outcome: 'lost', lost_reason: 'price_too_high', closed_at: '2030-03-13T21:30:00.000Z' });
    await mockApi(page, { '/v1/deals/:id': json(lost), [CONTACT]: json(contact(1)) });
    await page.goto(DETAIL);
    const main = page.getByRole('main');
    await expect(main.getByText('Lost', { exact: true })).toBeVisible();
    await expect(main.getByText('Price too high')).toBeVisible();
    await expect(main.getByText(/Mar 14, 2030.*01:30/)).toBeVisible();
    await expect(main.getByText('price_too_high')).toHaveCount(0);
  });

  test('revenue omitted by the API: no amount line, no 0', async ({ page }) => {
    await mockApi(page, { '/v1/deals/:id': json(withoutRevenue(1)), [CONTACT]: json(contact(1)) });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Deal', level: 1 })).toBeVisible();
    await expect(page.getByRole('main').getByText('Amount', { exact: true })).toHaveCount(0);
    await expect(page.getByText(/\b0\.00\b|AED|undefined|NaN/)).toHaveCount(0);
  });

  test('no assignee or id is shown; an open deal without a lead has no lead line', async ({ page }) => {
    await mockApi(page, {
      '/v1/deals/:id': json({ ...ONE, inquiry_id: null, assignee_membership_id: id('contact', 9) }),
      [CONTACT]: json(contact(1)),
    });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: /AED\s?2,500\.00/, level: 1 })).toBeVisible();
    await expect(page.getByText(/assignee|assigned/i)).toHaveCount(0);
    await expect(page.getByRole('link', { name: /Open lead/ })).toHaveCount(0);
    for (const hidden of [id('contact', 9), ONE.id, id('inquiry', 1)]) {
      await expect(page.getByText(hidden)).toHaveCount(0);
    }
  });

  for (const [name, refused] of [
    ['403', forbidden],
    ['404', notFound],
    ['410', erased],
    ['500', serverError],
  ] as const) {
    test(`if the contact read answers ${name}, the link says "Open contact", never an id`, async ({ page }) => {
      await mockApi(page, { '/v1/deals/:id': record, [CONTACT]: refused });
      await page.goto(DETAIL);
      const contactLink = page.getByRole('main').getByRole('link', { name: 'Open contact' });
      await expect(contactLink).toHaveAttribute('href', `/contacts/${id('contact', 1)}`, { timeout: 15_000 });
      await expect(page.getByRole('main').getByText(id('contact', 1))).toHaveCount(0);
      await expect(page.locator('[data-state="error"]')).toHaveCount(0);
      await expect(page.getByRole('heading', { name: /AED\s?2,500\.00/, level: 1 })).toBeVisible();
    });
  }

  test('loading: a record skeleton in the final layout', async ({ page }) => {
    await mockApi(page, { '/v1/deals/:id': slow(1000, record), [CONTACT]: json(contact(1)) });
    await page.goto(DETAIL);
    await expect(page.locator('[data-state="loading"][data-variant="record"]')).toBeVisible();
    await expect(page.getByRole('heading', { name: /AED\s?2,500\.00/, level: 1 })).toBeVisible();
  });

  test('error: words and a retry that works', async ({ page }) => {
    let calls = 0;
    await mockApi(page, {
      '/v1/deals/:id': (route) => {
        calls += 1;
        return calls <= 3 ? serverError(route) : record(route);
      },
      [CONTACT]: json(contact(1)),
    });
    await page.goto(DETAIL);
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Something went wrong on our side', { timeout: 15_000 });
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { name: /AED\s?2,500\.00/, level: 1 })).toBeVisible();
  });

  test('403 and 404 each show their designed state and no data', async ({ page }) => {
    await mockApi(page, { '/v1/deals/:id': forbidden });
    await page.goto(DETAIL);
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();

    await mockApi(page, { '/v1/deals/:id': notFound });
    await page.goto(`/deals/${id('deal', 2)}`);
    await expect(page.locator('[data-state="not-found"]')).toContainText('We could not find this record');
    await expect(page.getByText(id('deal', 2))).toHaveCount(0);
  });

  test('the section strip has Overview, Parties and Linked records, and is keyboard reachable', async ({ page }) => {
    await mockApi(page, { '/v1/deals/:id': record, [CONTACT]: json(contact(1)), [PARTIES]: list([contactParty(1)]) });
    await page.goto(DETAIL);
    const strip = page.getByRole('navigation', SECTIONS);
    await expect(strip.getByRole('link')).toHaveText(['Overview', 'Parties', 'Linked records']);
    await strip.getByRole('link', { name: 'Parties' }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`${ONE.id}/parties$`));
    await expect(strip.getByRole('link', { name: 'Parties' })).toHaveAttribute('aria-current', 'page');
  });
});

test.describe('deal parties', () => {
  const PATH = `${DETAIL}/parties`;

  test('loaded: a Contact and a Company link to their own screens, roles as words, no invented names', async ({ page }) => {
    await mockApi(page, { '/v1/deals/:id': record, [PARTIES]: list([contactParty(1), companyParty(2)]) });
    await page.goto(PATH);
    await expect(page.getByRole('heading', { name: /AED\s?2,500\.00/, level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Parties', level: 2 })).toBeVisible();
    const main = page.getByRole('main');
    const contactRow = main.locator(`a[href="/contacts/${id('contact', 1)}"]`);
    const companyRow = main.locator(`a[href="/companies/${id('company', 2)}"]`);
    await expect(contactRow).toContainText('Contact');
    await expect(contactRow).toContainText('Guarantor');
    await expect(companyRow).toContainText('Company');
    await expect(companyRow).toContainText('Payer');
    await expect(main.getByText(/guarantor$|payer$/)).toHaveCount(0); // never the raw code
    await expect(page).toHaveTitle('Deal · Parties · Clinic CRM');
  });

  test('empty: says what the place is for', async ({ page }) => {
    await mockApi(page, { '/v1/deals/:id': record, [PARTIES]: list([]) });
    await page.goto(PATH);
    await expect(page.locator('[data-state="empty"]')).toContainText('No parties on this deal yet');
  });

  test('loading, 403 and error with a retry that works; the record header stays', async ({ page }) => {
    await mockApi(page, { '/v1/deals/:id': record, [PARTIES]: slow(1000, list([contactParty(1)])) });
    await page.goto(PATH);
    await expect(page.locator('[data-state="loading"][data-variant="table"]')).toBeVisible();
    await expect(page.getByRole('main').locator(`a[href="/contacts/${id('contact', 1)}"]`)).toBeVisible();

    await mockApi(page, { '/v1/deals/:id': record, [PARTIES]: forbidden });
    await page.goto(PATH);
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(page.getByRole('heading', { name: /AED\s?2,500\.00/, level: 1 })).toBeVisible();

    let calls = 0;
    await mockApi(page, {
      '/v1/deals/:id': record,
      [PARTIES]: (route) => {
        calls += 1;
        return calls <= 3 ? serverError(route) : list([contactParty(1)])(route);
      },
    });
    await page.goto(PATH);
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Something went wrong on our side', { timeout: 15_000 });
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('main').locator(`a[href="/contacts/${id('contact', 1)}"]`)).toBeVisible();
  });

  test('the deal missing (404) shows the not-found state and no parties call', async ({ page }) => {
    const parties = recording(list([contactParty(1)]));
    await mockApi(page, { '/v1/deals/:id': notFound, [PARTIES]: parties });
    await page.goto(PATH);
    await expect(page.locator('[data-state="not-found"]')).toBeVisible();
    expect(parties.queries).toEqual([]);
  });
});

test.describe('deal linked records', () => {
  const PATH = `${DETAIL}/subjects`;

  test('loaded: type and role as words, not links, never an id', async ({ page }) => {
    const row = subjectLink(1);
    await mockApi(page, { '/v1/deals/:id': record, [SUBJECTS]: list([row, subjectLink(2, { subject_type: 'dental.visit', role: 'booked_for' })]) });
    await page.goto(PATH);
    await expect(page.getByRole('heading', { name: 'Linked records', level: 2 })).toBeVisible();
    const main = page.getByRole('main');
    await expect(main.getByText('Dental treatment plan')).toBeVisible();
    await expect(main.getByText('Primary plan')).toBeVisible();
    await expect(main.getByText('Dental visit')).toBeVisible();
    await expect(main.getByText('Booked for')).toBeVisible();
    await expect(main.getByText(row.subject_id)).toHaveCount(0);
    await expect(main.locator('a[href*="treatment"], a[href*="dental"]')).toHaveCount(0);
    await expect(page).toHaveTitle('Deal · Linked records · Clinic CRM');
  });

  test('empty: says what the place is for', async ({ page }) => {
    await mockApi(page, { '/v1/deals/:id': record, [SUBJECTS]: list([]) });
    await page.goto(PATH);
    await expect(page.locator('[data-state="empty"]')).toContainText('No linked records on this deal yet');
  });

  test('loading, 403 and error with a retry that works; the record header stays', async ({ page }) => {
    await mockApi(page, { '/v1/deals/:id': record, [SUBJECTS]: slow(1000, list([subjectLink(1)])) });
    await page.goto(PATH);
    await expect(page.locator('[data-state="loading"][data-variant="table"]')).toBeVisible();
    await expect(page.getByRole('main').getByText('Dental treatment plan')).toBeVisible();

    await mockApi(page, { '/v1/deals/:id': record, [SUBJECTS]: forbidden });
    await page.goto(PATH);
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(page.getByRole('heading', { name: /AED\s?2,500\.00/, level: 1 })).toBeVisible();

    let calls = 0;
    await mockApi(page, {
      '/v1/deals/:id': record,
      [SUBJECTS]: (route) => {
        calls += 1;
        return calls <= 3 ? serverError(route) : list([subjectLink(1)])(route);
      },
    });
    await page.goto(PATH);
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Something went wrong on our side', { timeout: 15_000 });
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('main').getByText('Dental treatment plan')).toBeVisible();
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
      '/v1/deals': paged([[ONE], [TWO]]),
      '/v1/deals/:id': record,
      [PARTIES]: list([contactParty(1)]),
      [SUBJECTS]: list([subjectLink(1)]),
      [CONTACT]: json(contact(1)),
    });
    await page.goto('/deals');
    await page.getByRole('button', { name: 'Load more' }).click();
    await outcomeSelect(page).click();
    await page.getByRole('option', { name: 'Open' }).click();
    await link(page, 1).click();
    await expect(page.getByRole('heading', { name: /AED\s?2,500\.00/, level: 1 })).toBeVisible();
    const strip = page.getByRole('navigation', SECTIONS);
    await strip.getByRole('link', { name: 'Parties' }).click();
    await expect(page).toHaveURL(/\/parties$/);
    await strip.getByRole('link', { name: 'Linked records' }).click();
    await expect(page).toHaveURL(/\/subjects$/);
    for (const url of urls) {
      const { pathname, search } = new URL(url);
      expect(search).toBe('');
      expect(pathname).toMatch(/^\/(deals(\/[0-9a-f-]{36}(\/(parties|subjects))?)?)$/);
    }
    await expect(page).toHaveTitle('Deal · Linked records · Clinic CRM');
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage).filter((k) => k !== 'crm-locale'),
      session: Object.keys(sessionStorage),
    }));
    expect(stored).toEqual({ local: [], session: [] });
    const origin = new URL(page.url()).origin;
    expect(requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:'))).toEqual([]);
  });

  test('the sidebar uses the generic word for Deals', async ({ page }) => {
    await mockApi(page, { '/v1/deals': page1([ONE]) });
    await page.goto('/deals');
    const nav = page.getByRole('navigation', { name: 'Main' }).first();
    await expect(nav.getByRole('link', { name: 'Deals', exact: true })).toBeVisible();
    await expect(page.getByRole('main').getByText(/treatment|patients?|quote/i)).toHaveCount(0);
  });
});

type Setup = (page: Page) => Promise<void>;
const A11Y: { name: string; path: string; setup: Setup }[] = [
  {
    name: 'list loaded',
    path: '/deals',
    setup: (p) => mockApi(p, { '/v1/deals': page1([ONE, TWO, deal(3, { outcome: 'lost', lost_reason: 'price_too_high' })]) }),
  },
  { name: 'list empty', path: '/deals', setup: (p) => mockApi(p, { '/v1/deals': page1([]) }) },
  { name: 'list not permitted', path: '/deals', setup: (p) => mockApi(p, { '/v1/deals': forbidden }) },
  {
    name: 'detail loaded',
    path: DETAIL,
    setup: (p) =>
      mockApi(p, {
        '/v1/deals/:id': json(deal(1, { outcome: 'lost', lost_reason: 'price_too_high', closed_at: '2030-03-13T08:00:00.000Z' })),
        [CONTACT]: json(contact(1)),
      }),
  },
  { name: 'detail not found', path: DETAIL, setup: (p) => mockApi(p, { '/v1/deals/:id': notFound }) },
  {
    name: 'parties loaded',
    path: `${DETAIL}/parties`,
    setup: (p) => mockApi(p, { '/v1/deals/:id': record, [PARTIES]: list([contactParty(1), companyParty(2)]) }),
  },
  { name: 'parties empty', path: `${DETAIL}/parties`, setup: (p) => mockApi(p, { '/v1/deals/:id': record, [PARTIES]: list([]) }) },
  {
    name: 'linked records loaded',
    path: `${DETAIL}/subjects`,
    setup: (p) => mockApi(p, { '/v1/deals/:id': record, [SUBJECTS]: list([subjectLink(1), subjectLink(2)]) }),
  },
  { name: 'linked records empty', path: `${DETAIL}/subjects`, setup: (p) => mockApi(p, { '/v1/deals/:id': record, [SUBJECTS]: list([]) }) },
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
