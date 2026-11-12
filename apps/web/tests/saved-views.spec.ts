// UI1-07: saved views of the Leads list (pick one, save the applied filters, share) and Settings > Data > Saved views
// (rename, share, delete) in a real browser against a mocked API. Every write asserts method, path, If-Match on a PATCH,
// a UUID Idempotency-Key, the CSRF token and the exact body. A view keeps filters only. Synthetic data only.
import type { Route } from '@playwright/test';
import { byMethod, expect, expectWrite, recordWrites, test } from './fixtures';
import { chooseOption, DIRS, expectNoSeriousViolations, SCHEMES, themedPage } from './support/forms';
import { forbidden, id, inquiry, json, list, mockApi, page1, refuse } from './support/synthetic';

const LEADS = '/leads';
const SETTINGS = '/settings/data/saved-views';
const view = (n: number, over: Record<string, unknown> = {}) => ({
  id: id('contact', 60 + n),
  entity_type: 'inquiry',
  owner_member_id: id('contact', 1),
  name: `Test view ${n}`,
  filters: { outcome: 'won' },
  shared: false,
  version: 2,
  created_at: '2030-01-01T00:00:00.000Z',
  updated_at: '2030-01-01T00:00:00.000Z',
  ...over,
});
const WON = view(1);
const SHARED = view(2, { shared: true, filters: { stage_id: id('stage', 2), source_category: 'website' }, version: 5 });

/** The views API: GET lists (and checks the entity type), the writes are recorded. */
const viewsApi = (views: unknown[] = [WON, SHARED], reply: Route | unknown = undefined) =>
  recordWrites(
    byMethod({
      GET: (route) => {
        expect(new URL(route.request().url()).searchParams.get('entity_type')).toBe('inquiry');
        return list(views)(route);
      },
      POST: json(view(9), 201),
      PATCH: json(view(1, { version: 3 })),
      DELETE: json({ id: WON.id }),
    }),
    reply ? [reply as never] : [],
  );

const recordingLeads = () => {
  const queries: string[] = [];
  const answer = (route: Route) => {
    queries.push(new URL(route.request().url()).search);
    return page1([inquiry(1), inquiry(2, { outcome: 'won' })])(route);
  };
  return Object.assign(answer, { queries });
};

test.describe('saved views on the Leads list', () => {
  test('a saved view is picked from the list and applies its filters', async ({ page }) => {
    const leads = recordingLeads();
    await mockApi(page, { '/v1/saved-views': viewsApi(), '/v1/inquiries': leads });
    await page.goto(LEADS);
    await expect(page.getByRole('button', { name: /^Filters/ })).toBeVisible();
    await chooseOption(page, page.getByRole('main'), 'View', 'Test view 2');
    await expect.poll(() => leads.queries.at(-1)).toContain('source_category=website');
    expect(leads.queries.at(-1)).toContain(`stage_id=${id('stage', 2)}`);
    await chooseOption(page, page.getByRole('main'), 'View', 'Test view 1');
    await expect(page.getByRole('tab', { name: /^Won/ })).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => leads.queries.at(-1)).toBe('?outcome=won');
    expect(new URL(page.url()).search).toBe('');
  });

  test('Save view appears only once a filter is applied, and sends the name, the filters and shared', async ({ page }) => {
    const api = viewsApi([]);
    await mockApi(page, { '/v1/saved-views': api, '/v1/inquiries': recordingLeads() });
    await page.goto(LEADS);
    await expect(page.getByRole('button', { name: 'Save view' })).toHaveCount(0);
    await page.getByRole('tab', { name: /^Lost/ }).click();
    await page.getByRole('button', { name: 'Save view' }).click();
    const sheet = page.getByRole('dialog', { name: 'Save this view' });
    await sheet.getByLabel('Name').fill('  Lost this month ');
    await sheet.getByText('Share with everyone who can see leads').click();
    await sheet.getByRole('button', { name: 'Save view' }).click();
    await expect(page.getByText('View saved')).toBeVisible();
    expectWrite(api.sent[0], {
      method: 'POST',
      path: '/v1/saved-views',
      body: { entity_type: 'inquiry', name: 'Lost this month', filters: { outcome: 'lost' }, shared: true },
    });
  });

  test('a name is required: caught in the form, nothing sent', async ({ page }) => {
    const api = viewsApi([]);
    await mockApi(page, { '/v1/saved-views': api, '/v1/inquiries': recordingLeads() });
    await page.goto(LEADS);
    await page.getByRole('tab', { name: /^Open/ }).click();
    await page.getByRole('button', { name: 'Save view' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Save view' }).click();
    await expect(page.getByText('Enter a name for this view.').first()).toBeVisible();
    expect(api.sent).toHaveLength(0);
  });

  test('the list works when the views cannot be read', async ({ page }) => {
    await mockApi(page, { '/v1/saved-views': forbidden, '/v1/inquiries': recordingLeads() });
    await page.goto(LEADS);
    await expect(page.getByRole('table')).toBeVisible();
    await expect(page.getByLabel('View')).toHaveCount(0);
  });
});

test.describe('saved views settings', () => {
  test('lists the views with their filters in words and who can use them', async ({ page }) => {
    await mockApi(page, { '/v1/saved-views': viewsApi() });
    await page.goto(SETTINGS);
    await expect(page.getByRole('heading', { name: 'Saved views', level: 1 })).toBeVisible();
    const rows = page.getByRole('table', { name: 'Saved views' }).getByRole('row');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(1)).toContainText('Test view 1');
    await expect(rows.nth(1)).toContainText('Won');
    await expect(rows.nth(1)).toContainText('Only the owner');
    await expect(rows.nth(2)).toContainText('Source: Website');
    await expect(rows.nth(2)).toContainText('Shared');
    await expect(page.getByText('Choosing and ordering columns')).toBeVisible();
  });

  test('edit sends If-Match with the row version and only what changed', async ({ page }) => {
    const api = viewsApi();
    await mockApi(page, { '/v1/saved-views': api, '/v1/saved-views/:id': api });
    await page.goto(SETTINGS);
    await page.getByRole('button', { name: 'Edit Test view 2' }).click();
    const sheet = page.getByRole('dialog', { name: 'Edit view' });
    await sheet.getByLabel('Name').fill('Website leads');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('View updated')).toBeVisible();
    expectWrite(api.sent[0], {
      method: 'PATCH',
      path: `/v1/saved-views/${SHARED.id}`,
      ifMatch: '"5"',
      body: { name: 'Website leads' },
    });
  });

  test('saving with nothing changed says so and sends nothing', async ({ page }) => {
    const api = viewsApi();
    await mockApi(page, { '/v1/saved-views': api, '/v1/saved-views/:id': api });
    await page.goto(SETTINGS);
    await page.getByRole('button', { name: 'Edit Test view 1' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Nothing has changed yet.')).toBeVisible();
    expect(api.sent).toHaveLength(0);
  });

  test('delete asks first, then sends DELETE with no body; a refusal is said in words', async ({ page }) => {
    const api = viewsApi();
    await mockApi(page, { '/v1/saved-views': api, '/v1/saved-views/:id': api });
    await page.goto(SETTINGS);
    await page.getByRole('button', { name: 'Delete Test view 1' }).click();
    const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: /Delete "Test view 1"\?/ }));
    await expect(dialog).toBeVisible();
    expect(api.sent).toHaveLength(0);
    await dialog.getByRole('button', { name: 'Delete view' }).click();
    await expect(page.getByText('View deleted')).toBeVisible();
    expectWrite(api.sent[0], { method: 'DELETE', path: `/v1/saved-views/${WON.id}` });
  });

  test('deleting a view that is not yours says it cannot be found, and the dialog stays', async ({ page }) => {
    const api = viewsApi([WON, SHARED], refuse(404, 'not_found', 'Not found'));
    await mockApi(page, { '/v1/saved-views': api, '/v1/saved-views/:id': api });
    await page.goto(SETTINGS);
    await page.getByRole('button', { name: 'Delete Test view 2' }).click();
    const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog', { name: /Delete "Test view 2"\?/ }));
    await dialog.getByRole('button', { name: 'Delete view' }).click();
    await expect(dialog.getByRole('alert')).toBeVisible();
  });

  test('empty and not-permitted states', async ({ page }) => {
    await mockApi(page, { '/v1/saved-views': viewsApi([]) });
    await page.goto(SETTINGS);
    await expect(page.locator('[data-state="empty"]')).toContainText('No saved views yet');
    await mockApi(page, { '/v1/saved-views': forbidden });
    await page.reload();
    await expect(page.locator('[data-state="forbidden"], [data-state="not-permitted"]').first()).toBeVisible();
  });
});

for (const scheme of SCHEMES) {
  for (const dir of DIRS) {
    test(`saved views settings with the edit sheet open: ${scheme} ${dir}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, dir);
      await mockApi(page, { '/v1/saved-views': viewsApi() });
      await page.goto(SETTINGS);
      await expect(page.getByRole('table', { name: 'Saved views' })).toBeVisible();
      await expectNoSeriousViolations(page);
      await page.getByRole('button', { name: 'Edit Test view 1' }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expectNoSeriousViolations(page);
      await context.close();
    });
  }
}
