// M1-18b: the Company screens (list, detail, Contacts tab) in a real browser: every designed state, the archived
// toggle (kept in memory, never in the address), keyboard, privacy and axe in light, dark and right-to-left.
// The API has no merge for Companies (GET /v1/companies/{id} never answers 301), so there is no merge test.
// Synthetic data only (tests/support/synthetic.ts, tests/support/company.ts).
import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, mockSignedIn, test } from './fixtures';
import { companyLink } from './support/company';
import {
  company,
  contact,
  erased,
  forbidden,
  id,
  json,
  mockApi,
  notFound,
  page1,
  paged,
  serverError,
  slow,
  type Answer,
} from './support/synthetic';

const ONE = company(1);
const TWO = company(2, { name: 'Test Company Archived', status: 'archived' });
const DETAIL = `/companies/${ONE.id}`;
const record = json(ONE);

/** An answer that remembers the query of every request it saw. */
function recording(inner: Answer): Answer & { queries: string[] } {
  const queries: string[] = [];
  const answer = Object.assign(
    (route: Parameters<Answer>[0]) => {
      queries.push(new URL(route.request().url()).search);
      return inner(route);
    },
    { queries },
  );
  return answer;
}

test.describe('company list', () => {
  test('loaded: rows are real links to the detail screen, with a status badge', async ({ page }) => {
    await mockApi(page, { '/v1/companies': page1([ONE]), '/v1/companies/:id': record });
    await page.goto('/companies');
    await expect(page.getByRole('heading', { name: 'Companies', level: 1 })).toBeVisible();
    const link = page.getByRole('link', { name: 'Test Company 1' });
    await expect(link).toHaveAttribute('href', DETAIL);
    await expect(page.getByRole('main').getByText('Active', { exact: true })).toBeVisible();
    await expect(page.getByText('1 loaded')).toBeVisible();
    await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
    await expect(page).toHaveTitle('Companies · CRM Platform');
    await link.click();
    await expect(page).toHaveURL(new RegExp(`${ONE.id}$`));
    await expect(page.getByRole('heading', { name: 'Test Company 1', level: 1 })).toBeVisible();
  });

  test('empty: says what the place is for; the header still offers "New company"', async ({ page }) => {
    await mockApi(page, { '/v1/companies': page1([]) });
    await page.goto('/companies');
    await expect(page.getByRole('heading', { name: 'Companies', level: 1 })).toBeVisible();
    await expect(page.locator('[data-state="empty"]')).toContainText('No companies yet');
    await expect(page.locator('[data-state="empty"]')).toContainText('Companies you add or import will appear here');
    await expect(page.getByRole('main').getByRole('button', { name: 'New company' })).toBeVisible();
  });

  test('loading: a table skeleton, then the rows', async ({ page }) => {
    await mockApi(page, { '/v1/companies': slow(1000, page1([ONE])) });
    await page.goto('/companies');
    await expect(page.locator('[data-state="loading"][data-variant="table"]')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Test Company 1' })).toBeVisible();
  });

  test('error: words, the reference to quote, and a retry that works', async ({ page }) => {
    let calls = 0;
    await mockApi(page, {
      '/v1/companies': (route) => {
        calls += 1;
        return calls <= 3 ? serverError(route) : page1([ONE])(route);
      },
    });
    await page.goto('/companies');
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Something went wrong on our side', { timeout: 15_000 });
    await expect(alert).toContainText('corr-0001');
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('link', { name: 'Test Company 1' })).toBeVisible();
  });

  test('403: the not-permitted state, no rows', async ({ page }) => {
    await mockApi(page, { '/v1/companies': forbidden });
    await page.goto('/companies');
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Test Company 1' })).toHaveCount(0);
  });

  test('load more: the next page is added, the cursor stays out of the address', async ({ page }) => {
    const answer = paged([[ONE], [company(3)]]);
    await mockApi(page, { '/v1/companies': answer });
    await page.goto('/companies');
    await expect(page.getByText('1 loaded')).toBeVisible();
    await page.getByRole('button', { name: 'Load more' }).click();
    await expect(page.getByRole('link', { name: 'Test Company 3' })).toBeVisible();
    await expect(page.getByText('2 loaded')).toBeVisible();
    expect(answer.calls).toEqual([null, 'cursor-1']);
    expect(page.url()).not.toContain('cursor');
  });

  test('archived toggle: off sends no filter, on sends include_archived=true; address and storage stay clean', async ({ page }) => {
    const answer = recording((route) => {
      const archived = new URL(route.request().url()).searchParams.get('include_archived') === 'true';
      return page1(archived ? [ONE, TWO] : [ONE])(route);
    });
    await mockApi(page, { '/v1/companies': answer });
    await page.goto('/companies');
    await expect(page.getByRole('link', { name: 'Test Company 1' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Test Company Archived' })).toHaveCount(0);
    expect(answer.queries[0]).not.toContain('include_archived');
    const toggle = page.getByRole('main').getByRole('switch', { name: 'Show archived' });
    await expect(toggle).not.toBeChecked();
    await toggle.click({ force: true });
    await expect(page.getByRole('link', { name: 'Test Company Archived' })).toBeVisible();
    await expect(page.getByRole('main').getByText('Archived', { exact: true })).toBeVisible();
    expect(answer.queries.some((q) => q.includes('include_archived=true'))).toBe(true);
    expect(new URL(page.url()).search).toBe('');
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage).filter((k) => k !== 'crm-locale'),
      session: Object.keys(sessionStorage),
    }));
    expect(stored).toEqual({ local: [], session: [] });
    await toggle.click({ force: true });
    await expect(page.getByRole('link', { name: 'Test Company Archived' })).toHaveCount(0);
  });

  test('the toggle stays when the list is empty or refused, so the filter can be undone', async ({ page }) => {
    await mockApi(page, {
      '/v1/companies': (route) => {
        const archived = new URL(route.request().url()).searchParams.get('include_archived') === 'true';
        return page1(archived ? [] : [ONE])(route);
      },
    });
    await page.goto('/companies');
    const toggle = page.getByRole('main').getByRole('switch', { name: 'Show archived' });
    await toggle.click({ force: true });
    await expect(page.locator('[data-state="empty"]')).toBeVisible();
    await expect(toggle).toBeVisible();
    await toggle.click({ force: true });
    await expect(page.getByRole('link', { name: 'Test Company 1' })).toBeVisible();
  });

  test('keyboard: Tab reaches the row, then its link; Enter on the link opens the record', async ({ page }) => {
    await mockApi(page, { '/v1/companies': page1([ONE]), '/v1/companies/:id': record });
    await page.goto('/companies');
    const link = page.getByRole('link', { name: 'Test Company 1' });
    await expect(link).toBeVisible();
    const row = page.getByRole('row').filter({ has: link });
    for (let i = 0; i < 40; i += 1) {
      await page.keyboard.press('Tab');
      if (await row.evaluate((el) => el === document.activeElement)) break;
    }
    await expect(row).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(link).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`${ONE.id}$`));
  });

  test('keyboard: the archived switch is reachable and Space flips it', async ({ page }) => {
    const answer = recording(page1([ONE]));
    await mockApi(page, { '/v1/companies': answer });
    await page.goto('/companies');
    const toggle = page.getByRole('main').getByRole('switch', { name: 'Show archived' });
    await toggle.focus();
    await page.keyboard.press('Space');
    await expect(toggle).toBeChecked();
    await expect.poll(() => answer.queries.some((q) => q.includes('include_archived=true'))).toBe(true);
  });
});

test.describe('company detail', () => {
  test('loaded: name, status, custom fields read-only, fixed document title', async ({ page }) => {
    await mockApi(page, { '/v1/companies/:id': json(company(1, { custom_fields: { account_tier: 'Synthetic gold' } })) });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Test Company 1', level: 1 })).toBeVisible();
    await expect(page.getByRole('main').getByText('Active', { exact: true })).toBeVisible();
    await expect(page.getByText('account_tier')).toBeVisible();
    await expect(page.getByText('Synthetic gold')).toBeVisible();
    await expect(page).toHaveTitle('Company · CRM Platform');
    expect(await page.getByText(/\b(hidden|undefined|NaN|Invalid Date)\b/i).allInnerTexts()).toEqual([]);
  });

  test('no custom fields: no "Other details" section', async ({ page }) => {
    await mockApi(page, { '/v1/companies/:id': record });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Test Company 1', level: 1 })).toBeVisible();
    await expect(page.getByText('Other details')).toHaveCount(0);
  });

  test('archived: shows the Archived badge and says it accepts no new contacts', async ({ page }) => {
    await mockApi(page, { '/v1/companies/:id': json(TWO) });
    await page.goto(`/companies/${TWO.id}`);
    await expect(page.getByRole('heading', { name: 'Test Company Archived', level: 1 })).toBeVisible();
    await expect(page.getByRole('main').getByText('Archived', { exact: true })).toBeVisible();
    await expect(page.getByRole('main')).toContainText('accepts no new contacts');
  });

  test('loading: a record skeleton in the final layout', async ({ page }) => {
    await mockApi(page, { '/v1/companies/:id': slow(1000, record) });
    await page.goto(DETAIL);
    await expect(page.locator('[data-state="loading"][data-variant="record"]')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Test Company 1', level: 1 })).toBeVisible();
  });

  test('error: words and a retry that works', async ({ page }) => {
    let calls = 0;
    await mockApi(page, {
      '/v1/companies/:id': (route) => {
        calls += 1;
        return calls <= 3 ? serverError(route) : record(route);
      },
    });
    await page.goto(DETAIL);
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Something went wrong on our side', { timeout: 15_000 });
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { name: 'Test Company 1', level: 1 })).toBeVisible();
  });

  test('403, 404 and 410 each show their designed state and no data', async ({ page }) => {
    await mockApi(page, { '/v1/companies/:id': forbidden });
    await page.goto(DETAIL);
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();

    await page.unroute(/\/v1\/companies\/[0-9a-f-]{36}$/).catch(() => {});
    await mockApi(page, { '/v1/companies/:id': notFound });
    await page.goto(`/companies/${TWO.id}`);
    await expect(page.locator('[data-state="not-found"]')).toContainText('We could not find this record');
    await expect(page.getByText(TWO.id)).toHaveCount(0);

    await mockApi(page, { '/v1/companies/:id': erased });
    await page.goto(`/companies/${id('company', 3)}`);
    await expect(page.locator('[data-state="erased"]')).toContainText('This record was erased');
    await expect(page.getByText('Test Company')).toHaveCount(0);
  });
});

test.describe('company contacts tab', () => {
  const TAB = `${DETAIL}/contacts`;
  const API = '/v1/companies/:id/contacts';

  test('loaded: rows link to the contact screen; a role code is shown as words, never an id', async ({ page }) => {
    await mockApi(page, {
      '/v1/companies/:id': record,
      [API]: page1([companyLink(1, { role: 'billing_contact' }), companyLink(2)]),
    });
    await page.goto(TAB);
    await expect(page.getByRole('heading', { name: 'Test Company 1', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Contacts', level: 2 })).toBeVisible();
    const main = page.getByRole('main');
    await expect(main.locator(`a[href="/contacts/${id('contact', 1)}"]`)).toBeVisible();
    await expect(main.locator(`a[href="/contacts/${id('contact', 2)}"]`)).toBeVisible();
    await expect(main.getByText('Billing contact')).toBeVisible();
    await expect(main.getByText(id('contact', 1))).toHaveCount(0); // ids stay in the address only
    await expect(page).toHaveTitle('Company · Contacts · CRM Platform');
    await expect(
      page.getByRole('navigation', { name: 'Sections of this record' }).getByRole('link', { name: 'Contacts' }),
    ).toHaveAttribute('aria-current', 'page');
  });

  test('a row opens the contact screen', async ({ page }) => {
    await mockApi(page, {
      '/v1/companies/:id': record,
      [API]: page1([companyLink(1)]),
      '/v1/contacts/:id': json(contact(1)),
    });
    await page.goto(TAB);
    await page.getByRole('main').locator(`a[href="/contacts/${id('contact', 1)}"]`).click();
    await expect(page).toHaveURL(new RegExp(`/contacts/${id('contact', 1)}$`));
    await expect(page.getByRole('heading', { name: 'Test Contact One', level: 1 })).toBeVisible();
  });

  test('load more: the next page is added through the cursor', async ({ page }) => {
    const answer = paged([[companyLink(1)], [companyLink(2)]]);
    await mockApi(page, { '/v1/companies/:id': record, [API]: answer });
    await page.goto(TAB);
    await expect(page.getByText('1 loaded')).toBeVisible();
    await page.getByRole('button', { name: 'Load more' }).click();
    await expect(page.getByText('2 loaded')).toBeVisible();
    expect(answer.calls).toEqual([null, 'cursor-1']);
  });

  test('empty: says what the place is for', async ({ page }) => {
    await mockApi(page, { '/v1/companies/:id': record, [API]: page1([]) });
    await page.goto(TAB);
    await expect(page.locator('[data-state="empty"]')).toContainText('No contacts for this company yet');
  });

  test('403 on the tab: not-permitted, the record header stays', async ({ page }) => {
    await mockApi(page, { '/v1/companies/:id': record, [API]: forbidden });
    await page.goto(TAB);
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Test Company 1', level: 1 })).toBeVisible();
  });

  test('an unknown company shows not found, not an empty tab', async ({ page }) => {
    await mockApi(page, { '/v1/companies/:id': notFound, [API]: notFound });
    await page.goto(TAB);
    await expect(page.locator('[data-state="not-found"]')).toBeVisible();
  });

  test('the tab strip switches between Overview and Contacts and keeps the record', async ({ page }) => {
    await mockApi(page, { '/v1/companies/:id': record, [API]: page1([companyLink(1)]) });
    await page.goto(DETAIL);
    const strip = page.getByRole('navigation', { name: 'Sections of this record' });
    await expect(strip.getByRole('link')).toHaveText(['Overview', 'Contacts']);
    await strip.getByRole('link', { name: 'Contacts' }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`${ONE.id}/contacts$`));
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
      '/v1/companies': paged([[ONE], [company(3)]]),
      '/v1/companies/:id': record,
      '/v1/companies/:id/contacts': page1([companyLink(1)]),
    });
    await page.goto('/companies');
    await page.getByRole('button', { name: 'Load more' }).click();
    await page.getByRole('main').getByRole('switch', { name: 'Show archived' }).click({ force: true });
    await page.getByRole('link', { name: 'Test Company 1' }).click();
    await expect(page.getByRole('heading', { name: 'Test Company 1', level: 1 })).toBeVisible();
    await page.getByRole('navigation', { name: 'Sections of this record' }).getByRole('link', { name: 'Contacts' }).click();
    await expect(page).toHaveURL(/\/contacts$/);
    for (const url of urls) {
      const { pathname, search } = new URL(url);
      expect(search).toBe('');
      expect(pathname).toMatch(/^\/(companies(\/[0-9a-f-]{36}(\/contacts)?)?)$/);
    }
    await expect(page).toHaveTitle('Company · Contacts · CRM Platform');
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage).filter((k) => k !== 'crm-locale'),
      session: Object.keys(sessionStorage),
    }));
    expect(stored).toEqual({ local: [], session: [] });
    const origin = new URL(page.url()).origin;
    expect(requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:'))).toEqual([]);
  });
});

type Setup = (page: Page) => Promise<void>;
const A11Y: { name: string; path: string; setup: Setup }[] = [
  { name: 'list loaded', path: '/companies', setup: (p) => mockApi(p, { '/v1/companies': page1([ONE, TWO]) }) },
  { name: 'list empty', path: '/companies', setup: (p) => mockApi(p, { '/v1/companies': page1([]) }) },
  { name: 'list not permitted', path: '/companies', setup: (p) => mockApi(p, { '/v1/companies': forbidden }) },
  { name: 'detail loaded', path: DETAIL, setup: (p) => mockApi(p, { '/v1/companies/:id': json(company(1, { custom_fields: { account_tier: 'Synthetic gold' } })) }) },
  { name: 'detail archived', path: `/companies/${TWO.id}`, setup: (p) => mockApi(p, { '/v1/companies/:id': json(TWO) }) },
  { name: 'detail not found', path: DETAIL, setup: (p) => mockApi(p, { '/v1/companies/:id': notFound }) },
  { name: 'detail erased', path: DETAIL, setup: (p) => mockApi(p, { '/v1/companies/:id': erased }) },
  {
    name: 'contacts tab loaded',
    path: `${DETAIL}/contacts`,
    setup: (p) => mockApi(p, { '/v1/companies/:id': record, '/v1/companies/:id/contacts': page1([companyLink(1, { role: 'billing_contact' }), companyLink(2)]) }),
  },
  {
    name: 'contacts tab empty',
    path: `${DETAIL}/contacts`,
    setup: (p) => mockApi(p, { '/v1/companies/:id': record, '/v1/companies/:id/contacts': page1([]) }),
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
