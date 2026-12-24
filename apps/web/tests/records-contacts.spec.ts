// M1-18b: the Contact screens (list, detail, four tabs) in a real browser, with every designed state, the
// merge-keeps-the-tab open item from M1-18a, keyboard, privacy and axe in light, dark and right-to-left.
// The API is answered with synthetic data only (tests/support/synthetic.ts); this checks what each answer looks like
// on screen, not the server.
import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, mockSignedIn, test } from './fixtures';
import {
  company,
  contact,
  deal,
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
  redirectMerged,
  serverError,
  slow,
  stage,
  task,
} from './support/synthetic';

const ONE = contact(1);
const TWO = contact(2);
const DETAIL = `/contacts/${ONE.id}`;
const record = json(ONE);

test.describe('contact list', () => {
  test('loaded: rows are real links to the detail screen', async ({ page }) => {
    await mockApi(page, { '/v1/contacts': page1([ONE, TWO]), '/v1/contacts/:id': record });
    await page.goto('/contacts');
    await expect(page.getByRole('heading', { name: 'Contacts', level: 1 })).toBeVisible();
    const link = page.getByRole('link', { name: 'Test Contact One' });
    await expect(link).toHaveAttribute('href', DETAIL);
    await expect(page.getByRole('link', { name: 'Test Contact Two' })).toBeVisible();
    await expect(page.getByText('2 loaded')).toBeVisible();
    await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
    await expect(page).toHaveTitle('Contacts · CRM Platform');
    await link.click();
    await expect(page).toHaveURL(new RegExp(`${ONE.id}$`));
    await expect(page.getByRole('heading', { name: 'Test Contact One', level: 1 })).toBeVisible();
  });

  test('compact density: rows are 36px high, the header stays pinned while the rows scroll, and "New contact" is on the page', async ({ page }) => {
    await mockApi(page, { '/v1/contacts': page1([ONE, TWO]) });
    await page.goto('/contacts');
    const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Test Contact One' }) });
    await expect(row).toBeVisible();
    expect((await row.boundingBox())?.height).toBe(36);
    await expect(page.locator('th').first()).toHaveCSS('position', 'sticky');
    await expect(page.getByRole('main').getByRole('button', { name: /New contact/ })).toBeVisible();
  });

  test('empty: says what the place is for and what to do next', async ({ page }) => {
    await mockApi(page, { '/v1/contacts': page1([]) });
    await page.goto('/contacts');
    await expect(page.getByRole('heading', { name: 'Contacts', level: 1 })).toBeVisible();
    await expect(page.locator('[data-state="empty"]')).toContainText('No contacts yet');
    await expect(page.locator('[data-state="empty"]')).toContainText('Contacts you add or import will appear here');
  });

  test('loading: a table skeleton, then the rows', async ({ page }) => {
    await mockApi(page, { '/v1/contacts': slow(1000, page1([ONE])) });
    await page.goto('/contacts');
    await expect(page.locator('[data-state="loading"][data-variant="table"]')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toBeVisible();
  });

  test('error: words, the reference to quote, and a retry that works', async ({ page }) => {
    let calls = 0;
    await mockApi(page, {
      '/v1/contacts': (route) => {
        calls += 1;
        return calls <= 3 ? serverError(route) : page1([ONE])(route);
      },
    });
    await page.goto('/contacts');
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Something went wrong on our side', { timeout: 15_000 });
    await expect(alert).toContainText('corr-0001');
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toBeVisible();
  });

  test('403: the not-permitted state, no rows', async ({ page }) => {
    await mockApi(page, { '/v1/contacts': forbidden });
    await page.goto('/contacts');
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Test Contact One' })).toHaveCount(0);
  });

  test('load more: the next page is added, the count is announced, the cursor stays out of the address', async ({ page }) => {
    const answer = paged([[ONE], [TWO]]);
    await mockApi(page, { '/v1/contacts': answer });
    await page.goto('/contacts');
    await expect(page.getByText('1 loaded')).toBeVisible();
    await expect(page.getByText('1 loaded')).toHaveAttribute('aria-live', 'polite');
    await page.getByRole('button', { name: 'Load more' }).click();
    await expect(page.getByRole('link', { name: 'Test Contact Two' })).toBeVisible();
    await expect(page.getByText('2 loaded')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Load more' })).toHaveCount(0);
    expect(answer.calls).toEqual([null, 'cursor-1']);
    expect(page.url()).not.toContain('cursor');
  });

  test('keyboard: Tab reaches the row, then its link; Enter on the link opens the record', async ({ page }) => {
    await mockApi(page, { '/v1/contacts': page1([ONE, TWO]), '/v1/contacts/:id': record });
    await page.goto('/contacts');
    const link = page.getByRole('link', { name: 'Test Contact One' });
    await expect(link).toBeVisible();
    const row = page.getByRole('row').filter({ has: link });
    // the table's roving tab stop is the row; its link is the next stop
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

  test('keyboard: Enter on a focused row opens the record too', async ({ page }) => {
    await mockApi(page, { '/v1/contacts': page1([ONE]), '/v1/contacts/:id': record });
    await page.goto('/contacts');
    const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Test Contact One' }) });
    await row.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`${ONE.id}$`));
  });
});

test.describe('contact detail', () => {
  test('loaded: name, date of birth without a day shift, language, Location, contact points with badges', async ({ page }) => {
    await mockApi(page, { '/v1/contacts/:id': record });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Test Contact One', level: 1 })).toBeVisible();
    await expect(page.getByText('Mar 10, 1990')).toBeVisible();
    await expect(page.getByRole('main').getByText('Test Location Marina')).toBeVisible();
    await expect(page.getByText('050 000 0001')).toBeVisible(); // the server's `display`, never formatted here
    await expect(page.getByText('test.contact.1@example.invalid')).toBeVisible();
    await expect(page.getByText('Primary', { exact: true })).toBeVisible();
    await expect(page.getByText('Shared', { exact: true })).toBeVisible();
    await expect(page).toHaveTitle('Contact · CRM Platform'); // fixed, never the name on screen
  });

  test('omitted fields are not drawn at all; null shows "Not recorded"', async ({ page }) => {
    const { date_of_birth: _dob, location_id: _loc, ...partial } = ONE;
    await mockApi(page, {
      '/v1/contacts/:id': json({ ...partial, preferred_language: null }),
    });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Test Contact One', level: 1 })).toBeVisible();
    await expect(page.getByText('Date of birth')).toHaveCount(0);
    await expect(page.getByText('Location', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Preferred language')).toBeVisible();
    await expect(page.getByText('Not recorded')).toBeVisible();
    expect(await page.getByText(/\b(hidden|undefined|NaN|Invalid Date)\b/i).allInnerTexts()).toEqual([]);
  });

  test('custom fields show as read-only values when present', async ({ page }) => {
    await mockApi(page, { '/v1/contacts/:id': json(contact(1, { custom_fields: { referral_note: 'Synthetic value' } })) });
    await page.goto(DETAIL);
    await expect(page.getByText('referral_note')).toBeVisible();
    await expect(page.getByText('Synthetic value')).toBeVisible();
  });

  test('a refused Locations call does not break the record', async ({ page }) => {
    await mockApi(page, { '/v1/contacts/:id': record, '/v1/locations': forbidden });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Test Contact One', level: 1 })).toBeVisible();
    await expect(page.getByText('Test Location Marina')).toHaveCount(0);
    await expect(page.locator('[data-state="error"]')).toHaveCount(0);
  });

  test('loading: a record skeleton in the final layout', async ({ page }) => {
    await mockApi(page, { '/v1/contacts/:id': slow(1000, record) });
    await page.goto(DETAIL);
    await expect(page.locator('[data-state="loading"][data-variant="record"]')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Test Contact One', level: 1 })).toBeVisible();
  });

  test('403, 404 and 410 each show their designed state and no data', async ({ page }) => {
    await mockApi(page, { '/v1/contacts/:id': forbidden });
    await page.goto(DETAIL);
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();

    await page.unroute(/\/v1\/contacts\/[0-9a-f-]{36}$/).catch(() => {});
    await mockApi(page, { '/v1/contacts/:id': notFound });
    await page.goto(`/contacts/${TWO.id}`);
    await expect(page.locator('[data-state="not-found"]')).toContainText('We could not find this record');
    await expect(page.getByText(TWO.id)).toHaveCount(0); // the id is never echoed

    await mockApi(page, { '/v1/contacts/:id': erased });
    await page.goto(`/contacts/${id('contact', 3)}`);
    await expect(page.locator('[data-state="erased"]')).toContainText('This record was erased');
    await expect(page.getByText('Test Contact')).toHaveCount(0);
  });

  test('merged (301): follows to the survivor, moves the address and says what happened', async ({ page }) => {
    const OLD = id('contact', 5);
    const survivor = contact(6);
    // mockApi first: the real-server route that redirectMerged adds for OLD is registered last, so it wins
    await mockApi(page, { '/v1/contacts/:id': json(survivor) });
    const server = await redirectMerged(page, { resource: 'contacts', oldId: OLD, survivorId: survivor.id, survivorBody: survivor });
    try {
      await page.goto(`/contacts/${OLD}`);
      await expect(page).toHaveURL(new RegExp(`/contacts/${survivor.id}$`));
      await expect(page.getByRole('heading', { name: 'Test Contact Six', level: 1 })).toBeVisible();
      await expect(page.getByRole('status').filter({ hasText: 'was merged into this one' })).toBeVisible();
    } finally {
      await server.close();
    }
  });

  test('merged (301) from a tab: /contacts/:old/deals lands on /contacts/:survivor/deals (M1-18a open item)', async ({ page }) => {
    const OLD = id('contact', 5);
    const survivor = contact(6);
    await mockApi(page, {
      '/v1/contacts/:id': json(survivor),
      '/v1/contacts/:id/deals': page1([deal(1, { primary_contact_id: survivor.id })]),
    });
    const server = await redirectMerged(page, { resource: 'contacts', oldId: OLD, survivorId: survivor.id, survivorBody: survivor });
    try {
      await page.goto(`/contacts/${OLD}/deals`);
      await expect(page).toHaveURL(new RegExp(`/contacts/${survivor.id}/deals$`));
      await expect(page.getByRole('navigation', { name: 'Sections of this record' }).getByRole('link', { name: 'Deals' })).toHaveAttribute('aria-current', 'page');
      await expect(page.getByRole('link', { name: /2,500\.00/ })).toBeVisible();
      await expect(page.getByRole('status').filter({ hasText: 'was merged into this one' })).toBeVisible();
    } finally {
      await server.close();
    }
  });
});

test.describe('contact tabs', () => {
  const tabs = [
    { name: 'Leads', path: 'leads', api: 'inquiries', empty: 'No leads for this contact yet' },
    { name: 'Deals', path: 'deals', api: 'deals', empty: 'No deals for this contact yet' },
    { name: 'Activities', path: 'activities', api: 'tasks', empty: 'No activities for this contact yet' },
    { name: 'Companies', path: 'companies', api: 'companies', empty: 'No companies for this contact yet' },
  ];
  const rows: Record<string, unknown[]> = {
    leads: [inquiry(1, { stage_id: id('stage', 1) })],
    deals: [deal(1, { amount_minor: 250000, currency: 'AED' })],
    activities: [task(1)],
    companies: [company(1)],
  };
  const link: Record<string, string> = {
    leads: `/leads/${id('inquiry', 1)}`,
    deals: `/deals/${id('deal', 1)}`,
    activities: `/activities/${id('task', 1)}`,
    companies: `/companies/${id('company', 1)}`,
  };

  for (const tab of tabs) {
    const apiPath = tab.path === 'companies' ? '/v1/contacts/:id/companies' : `/v1/contacts/:id/${tab.api}`;
    const answer = (data: unknown[]) => (tab.path === 'companies' ? list(data) : page1(data));

    test(`${tab.name}: rows link to the related record's own screen`, async ({ page }) => {
      await mockApi(page, { '/v1/contacts/:id': record, [apiPath]: answer(rows[tab.path] ?? []) });
      await page.goto(`${DETAIL}/${tab.path}`);
      await expect(page.getByRole('heading', { name: 'Test Contact One', level: 1 })).toBeVisible();
      await expect(page.getByRole('heading', { name: tab.name, level: 2 })).toBeVisible();
      const main = page.getByRole('main');
      await expect(main.locator(`a[href="${link[tab.path]}"]`)).toBeVisible();
      await expect(page).toHaveTitle(`Contact · ${tab.name} · CRM Platform`);
    });

    test(`${tab.name}: empty state says what the place is for`, async ({ page }) => {
      await mockApi(page, { '/v1/contacts/:id': record, [apiPath]: answer([]) });
      await page.goto(`${DETAIL}/${tab.path}`);
      await expect(page.locator('[data-state="empty"]')).toContainText(tab.empty);
    });

    test(`${tab.name}: 403 shows the not-permitted state, the rest of the record stays`, async ({ page }) => {
      await mockApi(page, { '/v1/contacts/:id': record, [apiPath]: forbidden });
      await page.goto(`${DETAIL}/${tab.path}`);
      await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Test Contact One', level: 1 })).toBeVisible();
    });
  }

  test('Leads: the stage name comes from the stages lookup; an unknown stage says so', async ({ page }) => {
    await mockApi(page, {
      '/v1/contacts/:id': record,
      '/v1/contacts/:id/inquiries': page1([inquiry(1, { stage_id: id('stage', 1) }), inquiry(2, { stage_id: id('stage', 9) })]),
      '/v1/inquiry-stages': list([stage(1, 'open', 'Test stage open')]),
    });
    await page.goto(`${DETAIL}/leads`);
    await expect(page.getByText('Test stage open')).toBeVisible();
    await expect(page.getByText('Unknown stage')).toBeVisible();
  });

  test('Leads: a refused stages call still shows the rows', async ({ page }) => {
    await mockApi(page, {
      '/v1/contacts/:id': record,
      '/v1/contacts/:id/inquiries': page1([inquiry(1)]),
      '/v1/inquiry-stages': forbidden,
    });
    await page.goto(`${DETAIL}/leads`);
    await expect(page.getByText('Unknown stage')).toBeVisible();
    await expect(page.locator('[data-state="error"]')).toHaveCount(0);
  });

  test('Deals: money uses the currency decimals and the date uses the Location time zone', async ({ page }) => {
    await mockApi(page, {
      '/v1/contacts/:id': record,
      '/v1/contacts/:id/deals': page1([deal(1, { amount_minor: 123456, currency: 'AED', created_at: '2030-03-10T21:00:00.000Z' })]),
    });
    await page.goto(`${DETAIL}/deals`);
    await expect(page.getByText(/1,234\.56/)).toBeVisible();
    await expect(page.getByText('Mar 11, 2030')).toBeVisible(); // 21:00 UTC is already the 11th in Dubai
  });

  test('Deals: a deal without its amount (revenue omitted) shows no amount, not 0', async ({ page }) => {
    const { amount_minor: _a, currency: _c, ...noMoney } = deal(1);
    await mockApi(page, { '/v1/contacts/:id': record, '/v1/contacts/:id/deals': page1([noMoney]) });
    await page.goto(`${DETAIL}/deals`);
    await expect(page.getByRole('main').locator(`a[href="/deals/${id('deal', 1)}"]`)).toBeVisible();
    await expect(page.getByText(/\b0\.00\b|undefined|NaN/)).toHaveCount(0);
  });

  test('the tab strip is keyboard reachable and switching tabs keeps the record', async ({ page }) => {
    await mockApi(page, { '/v1/contacts/:id': record, '/v1/contacts/:id/deals': page1([deal(1)]) });
    await page.goto(DETAIL);
    const strip = page.getByRole('navigation', { name: 'Sections of this record' });
    await strip.getByRole('link', { name: 'Deals' }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`${ONE.id}/deals$`));
    await expect(strip.getByRole('link', { name: 'Deals' })).toHaveAttribute('aria-current', 'page');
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
      '/v1/contacts': paged([[ONE], [TWO]]),
      '/v1/contacts/:id': record,
      '/v1/contacts/:id/deals': page1([deal(1)]),
    });
    await page.goto('/contacts');
    await page.getByRole('button', { name: 'Load more' }).click();
    await page.getByRole('link', { name: 'Test Contact One' }).click();
    await expect(page.getByRole('heading', { name: 'Test Contact One', level: 1 })).toBeVisible();
    await page.getByRole('navigation', { name: 'Sections of this record' }).getByRole('link', { name: 'Deals' }).click();
    await expect(page).toHaveURL(/\/deals$/);
    for (const url of urls) {
      const { pathname, search } = new URL(url);
      expect(search).toBe('');
      expect(pathname).toMatch(/^\/(contacts(\/[0-9a-f-]{36}(\/deals)?)?)$/);
    }
    await expect(page).toHaveTitle('Contact · Deals · CRM Platform');
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage).filter((k) => k !== 'crm-locale'),
      session: Object.keys(sessionStorage),
    }));
    expect(stored).toEqual({ local: [], session: [] });
    const origin = new URL(page.url()).origin;
    expect(requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:'))).toEqual([]);
  });

  test('the sidebar and tab strip use the generic words', async ({ page }) => {
    await mockApi(page, { '/v1/contacts/:id': record });
    await page.goto(DETAIL);
    const nav = page.getByRole('navigation', { name: 'Main' }).first();
    await expect(nav.getByRole('link', { name: 'Contacts', exact: true })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Leads', exact: true })).toBeVisible();
    await expect(page.getByText(/patients?|enquir/i)).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Sections of this record' }).getByRole('link')).toHaveText(['Overview', 'Leads', 'Deals', 'Activities', 'Companies']);
  });
});

type Setup = (page: Page) => Promise<void>;
const A11Y: { name: string; path: string; setup: Setup }[] = [
  { name: 'list loaded', path: '/contacts', setup: (p) => mockApi(p, { '/v1/contacts': page1([ONE, TWO]) }) },
  { name: 'list empty', path: '/contacts', setup: (p) => mockApi(p, { '/v1/contacts': page1([]) }) },
  { name: 'list not permitted', path: '/contacts', setup: (p) => mockApi(p, { '/v1/contacts': forbidden }) },
  { name: 'detail loaded', path: DETAIL, setup: (p) => mockApi(p, { '/v1/contacts/:id': record }) },
  { name: 'detail not found', path: DETAIL, setup: (p) => mockApi(p, { '/v1/contacts/:id': notFound }) },
  { name: 'detail erased', path: DETAIL, setup: (p) => mockApi(p, { '/v1/contacts/:id': erased }) },
  {
    name: 'deals tab loaded',
    path: `${DETAIL}/deals`,
    setup: (p) => mockApi(p, { '/v1/contacts/:id': record, '/v1/contacts/:id/deals': page1([deal(1)]) }),
  },
  {
    name: 'leads tab loaded',
    path: `${DETAIL}/leads`,
    setup: (p) => mockApi(p, { '/v1/contacts/:id': record, '/v1/contacts/:id/inquiries': page1([inquiry(1)]) }),
  },
  {
    name: 'activities tab empty',
    path: `${DETAIL}/activities`,
    setup: (p) => mockApi(p, { '/v1/contacts/:id': record, '/v1/contacts/:id/tasks': page1([]) }),
  },
  {
    name: 'companies tab loaded',
    path: `${DETAIL}/companies`,
    setup: (p) => mockApi(p, { '/v1/contacts/:id': record, '/v1/contacts/:id/companies': list([company(1)]) }),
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
