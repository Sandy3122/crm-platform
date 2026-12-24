// M1-18b: the Activity screens (API name: task; list and detail, no tabs) in a real browser: every designed state,
// the state filter (kept in memory, sent as the API's `state` query, never in the address), the due time in the
// Location's time zone, the contact and lead links, keyboard, privacy and axe in light, dark and right-to-left.
// Tasks cannot be merged (no 301 for them), so there is no merge test. Synthetic data only.
import AxeBuilder from '@axe-core/playwright';
import type { Page, Route } from '@playwright/test';
import { expect, mockSignedIn, test } from './fixtures';
import {
  type Answer,
  contact,
  erased,
  forbidden,
  id,
  json,
  mockApi,
  notFound,
  page1,
  paged,
  redirectMerged,
  serverError,
  slow,
  task,
} from './support/synthetic';

const ONE = task(1);
const TWO = task(2, { title: 'Test activity 2', state: 'done', type_code: 'send_quote' });
const DETAIL = `/activities/${ONE.id}`;
const record = json(ONE);
const CONTACT = '/v1/contacts/:id';

const queryOf = (route: Route) => new URL(route.request().url()).searchParams;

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

/** The list API as the server would answer: `state` narrows the rows. */
const byState = (rows: ReturnType<typeof task>[]): Answer => (route) => {
  const state = queryOf(route).get('state');
  return page1(state ? rows.filter((r) => r.state === state) : rows)(route);
};

test.describe('activity list', () => {
  test('loaded: title link, readable type, state badge, due time in the Location zone, Location name', async ({ page }) => {
    // 21:00 UTC on the 10th is already 01:00 on the 11th in Dubai
    const due = task(1, { due_at: '2030-03-10T21:00:00.000Z' });
    await mockApi(page, { '/v1/tasks': page1([due, TWO]), '/v1/tasks/:id': record });
    await page.goto('/activities');
    await expect(page.getByRole('heading', { name: 'Activities', level: 1 })).toBeVisible();
    const link = page.getByRole('link', { name: 'Test activity 1' });
    await expect(link).toHaveAttribute('href', `/activities/${ONE.id}`);
    const row = page.getByRole('row').filter({ has: link });
    await expect(row.getByText('Call back')).toBeVisible(); // call_back, as words
    await expect(row.getByText('Open', { exact: true })).toBeVisible();
    await expect(row.getByText(/Mar 11, 2030.*01:00/)).toBeVisible();
    await expect(row.getByText('Test Location Marina')).toBeVisible();
    await expect(page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Test activity 2' }) }).getByText('Done', { exact: true })).toBeVisible();
    await expect(page.getByText('2 loaded')).toBeVisible();
    await expect(page).toHaveTitle('Activities · CRM Platform');
    await link.click();
    await expect(page).toHaveURL(new RegExp(`${ONE.id}$`));
    await expect(page.getByRole('heading', { name: 'Test activity 1', level: 1 })).toBeVisible();
  });

  test('a task without a title shows its type, never a blank link', async ({ page }) => {
    await mockApi(page, { '/v1/tasks': page1([task(1, { title: null, type_code: 'call_back' })]) });
    await page.goto('/activities');
    const link = page.getByRole('main').locator(`a[href="/activities/${ONE.id}"]`);
    await expect(link).toHaveText('Call back');
  });

  test('a task without a Location is tenant-wide: it says so and uses the first Location zone; no due date is said', async ({ page }) => {
    await mockApi(page, {
      '/v1/tasks': page1([task(1, { location_id: null, due_at: '2030-03-10T21:00:00.000Z' }), task(2, { due_at: null })]),
    });
    await page.goto('/activities');
    await expect(page.getByText('All Locations')).toBeVisible();
    await expect(page.getByText(/Mar 11, 2030.*01:00/)).toBeVisible();
    await expect(page.getByText('No due date')).toBeVisible();
    expect(await page.getByText(/\b(null|undefined|NaN|Invalid Date)\b/).allInnerTexts()).toEqual([]);
  });

  test('empty: says what the place is for, and the header offers New activity (M1-18c2)', async ({ page }) => {
    await mockApi(page, { '/v1/tasks': page1([]) });
    await page.goto('/activities');
    await expect(page.getByRole('heading', { name: 'Activities', level: 1 })).toBeVisible();
    await expect(page.locator('[data-state="empty"]')).toContainText('No activities yet');
    await expect(page.locator('[data-state="empty"]')).toContainText('Calls and follow-ups');
    await expect(page.getByRole('main').getByRole('button', { name: 'New activity' })).toBeVisible();
  });

  test('loading: a table skeleton, then the rows', async ({ page }) => {
    await mockApi(page, { '/v1/tasks': slow(1000, page1([ONE])) });
    await page.goto('/activities');
    await expect(page.locator('[data-state="loading"][data-variant="table"]')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Test activity 1' })).toBeVisible();
  });

  test('error: words, the reference to quote, and a retry that works', async ({ page }) => {
    let calls = 0;
    await mockApi(page, {
      '/v1/tasks': (route) => {
        calls += 1;
        return calls <= 3 ? serverError(route) : page1([ONE])(route);
      },
    });
    await page.goto('/activities');
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Something went wrong on our side', { timeout: 15_000 });
    await expect(alert).toContainText('corr-0001');
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('link', { name: 'Test activity 1' })).toBeVisible();
  });

  test('403: the not-permitted state, no rows', async ({ page }) => {
    await mockApi(page, { '/v1/tasks': forbidden });
    await page.goto('/activities');
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Test activity 1' })).toHaveCount(0);
  });

  test('a refused Locations call still shows the rows (no Location name, no error)', async ({ page }) => {
    await mockApi(page, { '/v1/tasks': page1([ONE]), '/v1/locations': forbidden });
    await page.goto('/activities');
    await expect(page.getByRole('link', { name: 'Test activity 1' })).toBeVisible();
    await expect(page.getByText('Test Location Marina')).toHaveCount(0);
    await expect(page.locator('[data-state="error"]')).toHaveCount(0);
  });

  test('load more: the next page is added, the cursor stays out of the address', async ({ page }) => {
    const answer = paged([[ONE], [TWO]]);
    await mockApi(page, { '/v1/tasks': answer });
    await page.goto('/activities');
    await expect(page.getByText('1 loaded')).toBeVisible();
    await page.getByRole('button', { name: 'Load more' }).click();
    await expect(page.getByRole('link', { name: 'Test activity 2' })).toBeVisible();
    await expect(page.getByText('2 loaded')).toBeVisible();
    expect(answer.calls).toEqual([null, 'cursor-1']);
    expect(page.url()).not.toContain('cursor');
  });

  test('state filter: no `state` until chosen, then `state=done`; back to all sends none; address and storage stay clean', async ({ page }) => {
    const answer = recording(byState([ONE, TWO]));
    await mockApi(page, { '/v1/tasks': answer });
    await page.goto('/activities');
    await expect(page.getByRole('link', { name: 'Test activity 1' })).toBeVisible();
    expect(answer.queries[0]).not.toContain('state');
    const select = page.getByRole('main').locator('button[aria-haspopup="listbox"]');
    await expect(select).toContainText('All states');
    await select.click();
    await page.getByRole('option', { name: 'Done' }).click();
    await expect(page.getByRole('link', { name: 'Test activity 2' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Test activity 1' })).toHaveCount(0);
    expect(answer.queries.at(-1)).toContain('state=done');
    expect(new URL(page.url()).search).toBe('');
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage).filter((k) => k !== 'crm-locale'),
      session: Object.keys(sessionStorage),
    }));
    expect(stored).toEqual({ local: [], session: [] });
    await select.click();
    await page.getByRole('option', { name: 'All states' }).click();
    await expect(page.getByRole('link', { name: 'Test activity 1' })).toBeVisible();
    // back to all: the cached list shows at once (and may refresh in the background); no request ever carries another state
    expect(answer.queries.every((q) => q === '' || q === '?state=done')).toBe(true);
  });

  test('the state filter offers exactly the API states, and stays when a state has no rows so it can be undone', async ({ page }) => {
    await mockApi(page, { '/v1/tasks': byState([ONE]) });
    await page.goto('/activities');
    const select = page.getByRole('main').locator('button[aria-haspopup="listbox"]');
    await select.click();
    await expect(page.getByRole('option')).toHaveText(['All states', 'Open', 'Done', 'Cancelled']);
    await page.getByRole('option', { name: 'Cancelled' }).click();
    await expect(page.locator('[data-state="empty"]')).toContainText('No cancelled activities');
    await expect(page.locator('[data-state="empty"]')).not.toContainText('No activities yet');
    await expect(select).toBeVisible();
    await select.click();
    await page.getByRole('option', { name: 'All states' }).click();
    await expect(page.getByRole('link', { name: 'Test activity 1' })).toBeVisible();
  });

  test('keyboard: Tab reaches the row, then its link; Enter on the link opens the record', async ({ page }) => {
    await mockApi(page, { '/v1/tasks': page1([ONE]), '/v1/tasks/:id': record, [CONTACT]: json(contact(1)) });
    await page.goto('/activities');
    const link = page.getByRole('link', { name: 'Test activity 1' });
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

  test('keyboard: the state filter opens with Enter and a state is picked with the arrow keys', async ({ page }) => {
    const answer = recording(byState([ONE, TWO]));
    await mockApi(page, { '/v1/tasks': answer });
    await page.goto('/activities');
    const select = page.getByRole('main').locator('button[aria-haspopup="listbox"]');
    await select.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect.poll(() => answer.queries.at(-1)).toContain('state=');
  });
});

test.describe('activity detail', () => {
  test('loaded: title, type, state, due time in the Location zone, Location, contact name link, lead link, created and updated', async ({ page }) => {
    const full = task(1, {
      due_at: '2030-03-10T21:00:00.000Z',
      inquiry_id: id('inquiry', 1),
      created_at: '2030-03-01T21:30:00.000Z',
      updated_at: '2030-03-02T08:00:00.000Z',
    });
    await mockApi(page, { '/v1/tasks/:id': json(full), [CONTACT]: json(contact(1)) });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Test activity 1', level: 1 })).toBeVisible();
    const main = page.getByRole('main');
    await expect(main.getByText('Call back')).toBeVisible();
    await expect(main.getByText('Open', { exact: true })).toBeVisible();
    await expect(main.getByText(/Mar 11, 2030.*01:00/)).toBeVisible();
    await expect(main.getByText('Test Location Marina')).toBeVisible();
    await expect(main.getByRole('link', { name: 'Test Contact One' })).toHaveAttribute('href', `/contacts/${id('contact', 1)}`);
    await expect(main.getByRole('link', { name: 'Open lead' })).toHaveAttribute('href', `/leads/${id('inquiry', 1)}`);
    await expect(main.getByText(/Mar 2, 2030.*01:30/)).toBeVisible(); // 21:30 UTC on the 1st is 01:30 on the 2nd
    await expect(main.getByText(/Mar 2, 2030.*12:00/)).toBeVisible();
    await expect(page).toHaveTitle('Activity · CRM Platform'); // fixed, never the title on screen
    expect(await page.getByText(/\b(null|undefined|NaN|Invalid Date)\b/i).allInnerTexts()).toEqual([]);
  });

  test('no assignee is shown (no staff list exists to name one)', async ({ page }) => {
    await mockApi(page, { '/v1/tasks/:id': json(task(1, { assignee_membership_id: id('contact', 9) })), [CONTACT]: json(contact(1)) });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Test activity 1', level: 1 })).toBeVisible();
    await expect(page.getByText(/assignee|assigned/i)).toHaveCount(0);
    await expect(page.getByText(id('contact', 9))).toHaveCount(0);
  });

  test('no lead link when there is no inquiry; no contact line when contact_id is null', async ({ page }) => {
    await mockApi(page, { '/v1/tasks/:id': json(task(1, { contact_id: null, inquiry_id: null })) });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Test activity 1', level: 1 })).toBeVisible();
    await expect(page.getByRole('link', { name: /Open lead/ })).toHaveCount(0);
    await expect(page.getByRole('main').locator('a[href^="/contacts/"]')).toHaveCount(0);
  });

  test('tenant-wide task (no Location): says so; a title-less task is headed by its type', async ({ page }) => {
    await mockApi(page, { '/v1/tasks/:id': json(task(1, { location_id: null, title: null })), [CONTACT]: json(contact(1)) });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Call back', level: 1 })).toBeVisible();
    await expect(page.getByRole('main').getByText('All Locations')).toBeVisible();
  });

  for (const [name, refused] of [
    ['403', forbidden],
    ['404', notFound],
    ['410', erased],
    ['500', serverError],
  ] as const) {
    test(`if the contact read answers ${name}, the link says "Open contact", never an id`, async ({ page }) => {
      await mockApi(page, { '/v1/tasks/:id': record, [CONTACT]: refused });
      await page.goto(DETAIL);
      const link = page.getByRole('main').getByRole('link', { name: 'Open contact' });
      await expect(link).toHaveAttribute('href', `/contacts/${id('contact', 1)}`, { timeout: 15_000 });
      await expect(page.getByRole('main').getByText(id('contact', 1))).toHaveCount(0);
      await expect(page.locator('[data-state="error"]')).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'Test activity 1', level: 1 })).toBeVisible();
    });
  }

  test('a merged contact (301) does not move the person off the activity', async ({ page }) => {
    const OLD = id('contact', 5);
    const survivor = contact(6);
    await mockApi(page, { '/v1/tasks/:id': json(task(1, { contact_id: OLD })) });
    const server = await redirectMerged(page, { resource: 'contacts', oldId: OLD, survivorId: survivor.id, survivorBody: survivor });
    try {
      await page.goto(DETAIL);
      await expect(page.getByRole('main').getByRole('link', { name: 'Test Contact Six' })).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/activities/${ONE.id}$`));
      await expect(page.getByRole('heading', { name: 'Test activity 1', level: 1 })).toBeVisible();
    } finally {
      await server.close();
    }
  });

  test('loading: a record skeleton in the final layout', async ({ page }) => {
    await mockApi(page, { '/v1/tasks/:id': slow(1000, record), [CONTACT]: json(contact(1)) });
    await page.goto(DETAIL);
    await expect(page.locator('[data-state="loading"][data-variant="record"]')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Test activity 1', level: 1 })).toBeVisible();
  });

  test('error: words and a retry that works', async ({ page }) => {
    let calls = 0;
    await mockApi(page, {
      '/v1/tasks/:id': (route) => {
        calls += 1;
        return calls <= 3 ? serverError(route) : record(route);
      },
      [CONTACT]: json(contact(1)),
    });
    await page.goto(DETAIL);
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Something went wrong on our side', { timeout: 15_000 });
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { name: 'Test activity 1', level: 1 })).toBeVisible();
  });

  test('403, 404 and 410 each show their designed state and no data', async ({ page }) => {
    await mockApi(page, { '/v1/tasks/:id': forbidden });
    await page.goto(DETAIL);
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();

    await page.unroute(/\/v1\/tasks\/[0-9a-f-]{36}$/).catch(() => {});
    await mockApi(page, { '/v1/tasks/:id': notFound });
    await page.goto(`/activities/${TWO.id}`);
    await expect(page.locator('[data-state="not-found"]')).toContainText('We could not find this record');
    await expect(page.getByText(TWO.id)).toHaveCount(0);

    await mockApi(page, { '/v1/tasks/:id': erased });
    await page.goto(`/activities/${id('task', 3)}`);
    await expect(page.locator('[data-state="erased"]')).toContainText('This record was erased');
    await expect(page.getByText('Test activity')).toHaveCount(0);
  });

  test('there are no tabs: the record has no section strip', async ({ page }) => {
    await mockApi(page, { '/v1/tasks/:id': record, [CONTACT]: json(contact(1)) });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Test activity 1', level: 1 })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Sections of this record' })).toHaveCount(0);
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
      '/v1/tasks': paged([[ONE], [TWO]]),
      '/v1/tasks/:id': record,
      [CONTACT]: json(contact(1)),
    });
    await page.goto('/activities');
    await page.getByRole('button', { name: 'Load more' }).click();
    await page.getByRole('main').locator('button[aria-haspopup="listbox"]').click();
    await page.getByRole('option', { name: 'Open' }).click();
    await page.getByRole('link', { name: 'Test activity 1' }).click();
    await expect(page.getByRole('heading', { name: 'Test activity 1', level: 1 })).toBeVisible();
    for (const url of urls) {
      const { pathname, search } = new URL(url);
      expect(search).toBe('');
      expect(pathname).toMatch(/^\/(activities(\/[0-9a-f-]{36})?)$/);
    }
    await expect(page).toHaveTitle('Activity · CRM Platform');
    const stored = await page.evaluate(() => ({
      local: Object.keys(localStorage).filter((k) => k !== 'crm-locale'),
      session: Object.keys(sessionStorage),
    }));
    expect(stored).toEqual({ local: [], session: [] });
    const origin = new URL(page.url()).origin;
    expect(requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:'))).toEqual([]);
  });

  test('the sidebar uses the generic word for Activities', async ({ page }) => {
    await mockApi(page, { '/v1/tasks': page1([ONE]) });
    await page.goto('/activities');
    const nav = page.getByRole('navigation', { name: 'Main' }).first();
    await expect(nav.getByRole('link', { name: 'Activities', exact: true })).toBeVisible();
    await expect(page.getByRole('main').getByText(/\btasks?\b|patients?|enquir/i)).toHaveCount(0);
  });
});

type Setup = (page: Page) => Promise<void>;
const A11Y: { name: string; path: string; setup: Setup }[] = [
  { name: 'list loaded', path: '/activities', setup: (p) => mockApi(p, { '/v1/tasks': page1([ONE, TWO, task(3, { location_id: null, title: null, due_at: null, state: 'cancelled' })]) }) },
  { name: 'list empty', path: '/activities', setup: (p) => mockApi(p, { '/v1/tasks': page1([]) }) },
  { name: 'list not permitted', path: '/activities', setup: (p) => mockApi(p, { '/v1/tasks': forbidden }) },
  {
    name: 'detail loaded',
    path: DETAIL,
    setup: (p) => mockApi(p, { '/v1/tasks/:id': json(task(1, { inquiry_id: id('inquiry', 1) })), [CONTACT]: json(contact(1)) }),
  },
  { name: 'detail not found', path: DETAIL, setup: (p) => mockApi(p, { '/v1/tasks/:id': notFound }) },
  { name: 'detail erased', path: DETAIL, setup: (p) => mockApi(p, { '/v1/tasks/:id': erased }) },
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
