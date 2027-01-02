// M15-L6: Settings > Data > Lead log. Axe on the list and on the open Log details sheet, the keyboard path (open with
// Enter, close with Escape, focus back on View), and the search text never in the address. Four tests (budget: 10).
// Synthetic data only. Run at the milestone close, not per task.
import type { Page } from '@playwright/test';
import type { components } from '../src/api/schema.gen';
import { expect, test } from './fixtures';
import { expectNoSeriousViolations } from './support/forms';
import { json, mockApi } from './support/synthetic';
import { NOW, openWa } from './support/whatsapp';

type S = components['schemas'];
const PAGE = '/settings/data/lead-log';
const rowId = (n: number) => `01900000-0000-7000-8000-e9${String(n).padStart(10, '0')}`;
const SEARCHED = 'spring_sale_2027';

function row(n: number, over: Partial<S['LeadLogRow']> = {}): S['LeadLogRow'] {
  return {
    id: rowId(n),
    kind: 'attempt',
    at: '2030-03-11T07:30:00.000Z',
    source: { kind: 'incoming_webhook', id: null, name: 'Booking tool' },
    result: 'failed',
    reason: 'not_identified',
    step: 'matching',
    count: 1,
    lead_id: null,
    customer_new: null,
    can_send_again: true,
    can_dismiss: true,
    tracking: { utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'jan_newsletter', ad_campaign: null },
    summary: {
      landing_page: null,
      page_name: null,
      form_id: null,
      lead_ref: null,
      job_id: null,
      event: null,
      notice_status: null,
      field_names: ['event.id', 'note', 'utm_source'],
      http_status: 202,
    },
    ...over,
  };
}

const ROWS = [row(1), row(2, { result: 'lead_made', reason: null, step: null, lead_id: rowId(90), can_send_again: false, can_dismiss: false })];

function detail(n: number): S['LeadLogDetail'] {
  return {
    row: ROWS[n - 1] ?? row(n),
    timeline: [
      { at: '2030-03-11T07:30:00.000Z', step: 'received', code: null },
      { at: '2030-03-11T07:30:01.000Z', step: 'tried', code: 'not_identified', job_id: rowId(70), tries: 1 },
    ],
    next_try_at: null,
    body_kept_until: '2030-04-10T07:30:00.000Z',
    fields: [{ name: 'note', placed_as: null, reason: 'unmapped', value: 'synthetic note' }],
    hidden_fields: 0,
    values_shown: true,
    attribution: {
      utm_source: 'newsletter',
      utm_medium: 'email',
      utm_campaign: 'jan_newsletter',
      utm_term: null,
      utm_content: null,
      click_ids: [],
      campaign_name: null,
      ad_set_name: null,
      ad_name: null,
      campaign_id: null,
      ad_set_id: null,
      ad_id: null,
    },
    payload: { state: 'shown', data: { note: 'synthetic note', utm_source: 'newsletter' }, masked: 0 },
  };
}

async function visit(browser: import('@playwright/test').Browser): Promise<Page> {
  const page = await openWa(browser, { viewport: { width: 1440, height: 1000 } });
  await mockApi(page, {
    '/v1/lead-log': json({ data: ROWS, next_cursor: null, as_of: NOW, total: ROWS.length }),
    '/v1/lead-log/search': json({ data: [ROWS[1]], next_cursor: null, as_of: NOW, total: 1 }),
    '/v1/lead-log/:id': (route) => {
      const n = ROWS.findIndex((r) => route.request().url().includes(r.id)) + 1;
      return json(detail(n || 1))(route);
    },
  });
  await page.goto(PAGE);
  await expect(page.locator('[data-log-row]').first()).toBeVisible();
  return page;
}

test('the list: no serious axe finding', async ({ browser }) => {
  const page = await visit(browser);
  await expectNoSeriousViolations(page);
});

test('the open Log details sheet: no serious axe finding', async ({ browser }) => {
  const page = await visit(browser);
  await page.locator('[data-log-row]').first().getByRole('button', { name: 'View' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expectNoSeriousViolations(page);
});

test('keyboard: View opens the sheet, Escape closes it and focus goes back to View', async ({ browser }) => {
  const page = await visit(browser);
  const view = page.locator('[data-log-row]').first().getByRole('button', { name: 'View' });
  await view.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(view).toBeFocused();
});

test('search: the text goes in a POST body, never in the address', async ({ browser }) => {
  const page = await visit(browser);
  const sent = page.waitForRequest((r) => r.url().includes('/v1/lead-log/search') && r.method() === 'POST');
  await page.getByLabel('Search the log').fill(SEARCHED);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  expect((await sent).postDataJSON()).toMatchObject({ q: SEARCHED });
  expect(page.url()).not.toContain(SEARCHED);
  expect(new URL(page.url()).searchParams.has('q')).toBe(false);
});
