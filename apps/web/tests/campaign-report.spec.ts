// M16-09 (web part): the campaign report on /reports, the "Qualified" switch of the stages page and the "Ad and website"
// section of the lead page, in a real browser against a mocked API. What can hurt: a wrong or missing number, a left-out row
// not said in words, "qualified" shown as 0 while no stage is marked, a switch that writes the wrong thing, a click id or a
// person's value leaking to the address or storage, and a refused person seeing a hole. Synthetic data only.
import type { Locator, Page, Route } from '@playwright/test';
import type { components } from '../src/api/schema.gen';
import { expect, recordWrites, test, expectWrite } from './fixtures';
import { expectNoSeriousViolations, storageText } from './support/forms';
import { mockReports, RANGE, seen } from './support/reports';
import { type Answer, forbidden, id, inquiry, json, mockApi, notFound, refuse, serverError, stage } from './support/synthetic';

type S = components['schemas'];

const CAMPAIGN = '01900000-0000-7000-8000-fe0000000001';
const CHANNEL = '01900000-0000-7000-8000-fe0000000002';
const GROUPS = {
  data: [
    { field_id: CAMPAIGN, label: 'Campaign', url_names: ['utm_campaign'] },
    { field_id: CHANNEL, label: 'Channel', url_names: ['utm_medium'] },
  ],
};
const counts = (leads: number, qualified: number, booked: number, visited: number, customers: number) => ({
  leads,
  qualified,
  booked,
  visited,
  customers,
});
const row = (kind: S['CampaignReportRow']['kind'], label: string | null, n: ReturnType<typeof counts>, retired = false) => ({
  kind,
  option_id: kind === 'option' ? `01900000-0000-7000-8000-fd${String(label?.length ?? 0).padStart(10, '0')}` : null,
  label,
  retired,
  ...n,
});
const REPORT = (over: Partial<S['CampaignReport']> = {}): S['CampaignReport'] => ({
  data_as_of: new Date(Date.now() - 2 * 3_600_000).toISOString(),
  omitted: false,
  field: { id: CAMPAIGN, label: 'Campaign' },
  qualified_marked: true,
  total: counts(1240, 410, 520, 300, 66),
  data: [
    row('option', 'Spring offer', counts(800, 300, 350, 200, 40)),
    row('option', 'Old offer', counts(200, 60, 70, 50, 10), true),
    row('not_mapped', null, counts(130, 30, 60, 30, 8)),
    row('no_value', null, counts(90, 20, 30, 10, 6)),
    row('held', null, counts(20, 0, 10, 10, 2)),
  ],
  ...over,
});

const section = (page: Page): Locator =>
  page.locator('section', { has: page.getByRole('heading', { name: 'Campaigns', level: 2 }) }).first();
const cells = async (r: Locator): Promise<string[]> =>
  (await r.locator('th[scope="row"], td').allInnerTexts()).map((x) => x.trim().replace(/\s+/g, ' '));

async function open(page: Page, report: Answer, groups: Answer = json(GROUPS)): Promise<void> {
  await mockReports(page, { '/v1/reports/campaigns/groups': groups, '/v1/reports/campaigns': report });
  await page.goto(RANGE);
}

test.describe('the campaign report', () => {
  test('a total first, one row per option, the left-out rows in plain words, numbers in the page language', async ({ page }) => {
    const calls = seen(json(REPORT()));
    await open(page, calls);
    const s = section(page);
    await expect(s.getByRole('table')).toBeVisible();
    expect(await cells(s.locator('tr[data-row="total"]'))).toEqual(['Total', '1,240', '410', '520', '300', '66']);
    expect(await cells(s.locator('tr[data-row="option"]').first())).toEqual(['Spring offer', '800', '300', '350', '200', '40']);
    expect((await cells(s.locator('tr[data-row="option"]').nth(1)))[0]).toContain('Retired');
    expect((await cells(s.locator('tr[data-row="not_mapped"]')))[0]).toBe('Not matched yet');
    expect((await cells(s.locator('tr[data-row="no_value"]')))[0]).toBe('No campaign');
    expect((await cells(s.locator('tr[data-row="held"]')))[0]).toBe('Hidden from you');
    // the order of the rows is the API's: total, options, then the three left-out rows
    expect(await s.locator('tbody tr').evaluateAll((r) => r.map((x) => x.getAttribute('data-row')))).toEqual([
      'total', 'option', 'option', 'not_mapped', 'no_value', 'held',
    ]);
    // each left-out row that holds leads is explained under the table; the months and field of the page are what was asked
    await expect(s.locator('[data-note="campaign-not_mapped"]')).toContainText('not matched');
    await expect(s.locator('[data-note="campaign-held"]')).toContainText('held records you may not see');
    await expect(s.locator('[data-note="campaign-numbers"]')).toContainText('Customers: leads in a won stage today.');
    // a left-out row that holds no leads is not drawn, and has no note
    const zero = counts(0, 0, 0, 0, 0);
    await page.route(/\/v1\/reports\/campaigns(\?.*)?$/, (route) =>
      json(REPORT({ data: [row('option', 'Spring offer', counts(800, 300, 350, 200, 40)), row('not_mapped', null, zero), row('held', null, zero)] }))(route),
    );
    await page.reload();
    await expect(s.locator('tr[data-row="option"]')).toHaveCount(1);
    await expect(s.locator('tr[data-row="not_mapped"], tr[data-row="held"], [data-note="campaign-not_mapped"]')).toHaveCount(0);
    expect(calls.queries[0]?.get('field_id')).toBe(CAMPAIGN);
    expect(calls.queries[0]?.get('from')).toBe('2030-01-01');
    expect(calls.queries[0]?.get('to')).toBe('2030-03-01');
    expect(calls.queries[0]?.has('location_id')).toBe(false);
    await expect(s.getByText('Data as of')).toBeVisible();
    // the grouping is not an address or a stored value
    expect(page.url()).not.toContain(CAMPAIGN);
    expect(await storageText(page)).not.toContain(CAMPAIGN);
    await expect(s.getByRole('region', { name: 'By Campaign' })).toHaveAttribute('tabindex', '0');
    await expectNoSeriousViolations(page);
  });

  test('another grouping and another Location read the report again with exactly those', async ({ page }) => {
    const calls = seen(json(REPORT()));
    await open(page, calls);
    const s = section(page);
    await expect(s.getByRole('table')).toBeVisible();
    await s.getByRole('button', { name: /Group by/ }).click();
    await page.getByRole('option', { name: 'Channel', exact: true }).click();
    await expect.poll(() => calls.queries.at(-1)?.get('field_id')).toBe(CHANNEL);
    await s.getByRole('button', { name: /Location/ }).click();
    await page.getByRole('option', { name: 'Test Location Deira' }).click();
    await expect.poll(() => calls.queries.at(-1)?.get('location_id')).toBe(id('location', 2));
    expect(calls.queries.at(-1)?.get('field_id')).toBe(CHANNEL);
  });

  test('while no stage is marked as qualified the number is a dash with the way to fix it, never 0', async ({ page }) => {
    await open(page, json(REPORT({ qualified_marked: false, data: REPORT().data.map((r) => ({ ...r, qualified: 0 })), total: counts(1240, 0, 520, 300, 66) })));
    const s = section(page);
    await expect(s.getByRole('table')).toBeVisible();
    const total = await cells(s.locator('tr[data-row="total"]'));
    expect(total[2]).toContain('—');
    expect(total[2]).not.toMatch(/^0/);
    await expect(s.locator('[data-note="campaign-unmarked"]')).toContainText('Mark a stage as qualified to fill the Qualified column.');
    await s.getByRole('link', { name: 'Open stages' }).click();
    await expect(page).toHaveURL(/\/settings\/lead-settings\/stages$/);
  });

  test('no grouping yet, no leads and a grouping that is gone each say so', async ({ page }) => {
    let groups: Answer = json({ data: [] });
    let report: Answer = json(REPORT());
    await mockReports(page, { '/v1/reports/campaigns/groups': (r: Route) => groups(r), '/v1/reports/campaigns': (r: Route) => report(r) });
    await page.goto(RANGE);
    const s = section(page);
    await expect(s.getByText('Nothing to group by yet')).toBeVisible();
    await expect(s.locator('table')).toHaveCount(0);
    groups = json(GROUPS);
    report = json(REPORT({ total: counts(0, 0, 0, 0, 0), data: [] }));
    await page.reload();
    await expect(s.getByText(/No leads in these months/)).toBeVisible();
    report = json(REPORT({ omitted: true, total: counts(0, 0, 0, 0, 0), data: [], field: null }));
    await page.reload();
    await expect(s.getByText('This grouping is not available')).toBeVisible();
    await expect(s.getByRole('alert')).toHaveCount(0);
  });

  test('a busy report is tried once more by itself, then offers a button', async ({ page }) => {
    let calls = 0;
    const busy = refuse(429, 'rate_limited', 'Too many requests');
    await open(page, (route) => {
      calls += 1;
      return calls <= 1 ? busy(route) : json(REPORT())(route);
    });
    await expect(section(page).getByRole('table')).toBeVisible({ timeout: 15_000 });
    expect(calls).toBe(2);
    // busy for good: the page says so, and the button reads it again once the server is free
    let free = false;
    await page.route(/\/v1\/reports\/campaigns(\?.*)?$/, (route) => (free ? json(REPORT())(route) : busy(route)));
    await page.reload();
    const alert = section(page).getByRole('alert');
    await expect(alert).toContainText('The report is busy', { timeout: 15_000 });
    free = true;
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect(section(page).getByRole('table')).toBeVisible();
  });

  test('a person who may not see it gets the usual answer, and an index being built says so', async ({ page }) => {
    let report: Answer = forbidden;
    await mockReports(page, { '/v1/reports/campaigns/groups': json(GROUPS), '/v1/reports/campaigns': (r: Route) => report(r) });
    await page.goto(RANGE);
    const s = section(page);
    await expect(s.getByText('You do not have access to this report')).toBeVisible();
    await expect(s.locator('table')).toHaveCount(0);
    report = refuse(400, 'index_building', 'Index is being built');
    await page.reload();
    await expect(s.getByRole('alert')).toContainText('being prepared');
    await expect(page.getByRole('heading', { name: 'Reports', level: 1 })).toBeVisible();
  });
});

const STAGE_PAGE = '/settings/lead-settings/stages';

test.describe('the Qualified switch of the stages page', () => {
  // eight columns need a wide list: the table shows from a list 56rem wide, below that the stages are cards
  test.use({ viewport: { width: 1600, height: 900 } });

  test('reads the marked stages, writes only the one switch with its version and says what it changes', async ({ page }) => {
    const second = stage(2, 'won');
    const patch = recordWrites(json({ id: second.id, version: 2 }));
    await mockApi(page, {
      '/v1/reports/campaigns/qualified-stages': json({ data: [{ stage_id: id('stage', 1) }] }),
      '/v1/inquiry-stages/:id': patch,
    });
    await page.goto(STAGE_PAGE);
    const first = page.getByRole('switch', { name: 'Counts as qualified: Test stage 1' });
    const other = page.getByRole('switch', { name: 'Counts as qualified: Test stage 2' });
    await expect(first).toBeChecked();
    await expect(other).not.toBeChecked();
    await expect(page.getByText('Changing it also changes the numbers of past months.')).toBeVisible();
    await expect(other).toHaveAccessibleDescription(/numbers of past months/);
    await other.click({ force: true });
    await expect.poll(() => patch.sent.length).toBe(1);
    expectWrite(patch.sent[0], {
      method: 'PATCH',
      path: `/v1/inquiry-stages/${second.id}`,
      ifMatch: '"1"',
      body: { counts_as_qualified: true },
    });
    await expectNoSeriousViolations(page);
  });

  test('a refusal says so under the switch; after two people changed one stage the switch follows the latest and the next press carries its version', async ({ page }) => {
    await mockApi(page, { '/v1/inquiry-stages/:id': forbidden });
    await page.goto(STAGE_PAGE);
    const other = page.getByRole('switch', { name: 'Counts as qualified: Test stage 2' });
    await other.click({ force: true });
    await expect(page.getByRole('alert').first()).toBeVisible();
    await expect(other).not.toBeChecked();

    // someone else marks stage 2 in between: the first press answers 412, and the latest setting is read again
    let version = 1;
    let marked = false;
    const patch = recordWrites(json({ id: id('stage', 2), version: 3 }), []);
    const conflict = refuse(412, 'precondition_failed', 'Changed since you read it');
    await page.route(/\/v1\/inquiry-stages(\?.*)?$/, (route) =>
      json({ data: [stage(1, 'open'), { ...stage(2, 'won'), version }] })(route),
    );
    await page.route(/\/v1\/reports\/campaigns\/qualified-stages$/, (route) =>
      json({ data: marked ? [{ stage_id: id('stage', 2) }] : [] })(route),
    );
    await page.route(/\/v1\/inquiry-stages\/[0-9a-f-]{36}$/, (route) => {
      if (patch.sent.length === 0) {
        version = 2;
        marked = true;
        patch.sent.push({ method: 'PATCH', path: new URL(route.request().url()).pathname, headers: route.request().headers(), body: route.request().postDataJSON() });
        return conflict(route);
      }
      return patch(route);
    });
    await page.reload();
    const again = page.getByRole('switch', { name: 'Counts as qualified: Test stage 2' });
    await expect(again).not.toBeChecked();
    await again.click({ force: true });
    await expect(page.getByRole('alert').first()).toContainText(
      'Someone else changed this stage. It now shows the latest setting; press the switch again if you still want the change.',
    );
    await expect(again).toBeChecked();
    await again.click({ force: true });
    await expect.poll(() => patch.sent.length).toBe(2);
    expect(patch.sent[1]?.headers['if-match']).toBe('"2"');
    expect(patch.sent[1]?.body).toEqual({ counts_as_qualified: false });
  });
});

const LEAD = inquiry(1);
const DETAIL = `/leads/${LEAD.id}`;
const touch = (at: string, values: { name: string; label: string | null; value: string }[]) => ({
  at,
  page: 'https://shop.example.test/spring',
  referrer: 'https://news.example.test/',
  values,
});
const FIRST = touch('2030-03-02T09:00:00.000Z', [
  { name: 'utm_source', label: null, value: 'newsletter' },
  { name: 'utm_medium', label: null, value: 'email' },
  { name: 'utm_campaign', label: 'Campaign', value: 'spring-offer' },
  { name: 'utm_term', label: null, value: 'dental checkup' },
  { name: 'utm_content', label: null, value: 'banner' },
  { name: 'promo', label: 'Promotion code', value: 'SPRING10' },
]);

test.describe('the Ad and website section of the lead page', () => {
  test('shows the kept values, the page and the time, a returning visit as first and latest, and no click id', async ({ page }) => {
    await mockApi(page, {
      '/v1/inquiries/:id': json(LEAD),
      '/v1/contacts/:id': json({ id: id('contact', 1), name: 'Test Contact One', version: 1 }),
      '/v1/inquiries/:id/visit': json({ first: FIRST, latest: touch('2030-03-08T10:00:00.000Z', [{ name: 'utm_source', label: null, value: 'search' }]) }),
    });
    await page.goto(DETAIL);
    const s = page.locator('section', { has: page.getByRole('heading', { name: 'Ad and website', level: 2 }) });
    await expect(s).toBeVisible();
    await expect(s.getByRole('heading', { name: 'First visit', level: 3 })).toBeVisible();
    await expect(s.getByRole('heading', { name: 'Latest visit', level: 3 })).toBeVisible();
    for (const word of ['newsletter', 'email', 'spring-offer', 'dental checkup', 'banner', 'SPRING10', 'search']) {
      await expect(s).toContainText(word);
    }
    for (const label of ['Source', 'Medium', 'Campaign', 'Term', 'Content', 'First page', 'Time of the visit', 'Promotion code']) {
      await expect(s.getByText(label, { exact: true }).first()).toBeVisible();
    }
    await expect(s).toContainText('https://shop.example.test/spring');
    // nothing about a click id or a visitor id is on the page; a value never reaches the address or storage
    await expect(s).not.toContainText(/click|gclid|fbclid|visitor/i);
    expect(page.url()).not.toContain('spring-offer');
    expect(await storageText(page)).not.toContain('spring-offer');
    await expectNoSeriousViolations(page);
  });

  test('no visit, a refusal and a failed read: nothing, nothing, and an error with its own retry', async ({ page }) => {
    let visit: Answer = json({ first: null, latest: null });
    await mockApi(page, {
      '/v1/inquiries/:id': json(LEAD),
      '/v1/contacts/:id': json({ id: id('contact', 1), name: 'Test Contact One', version: 1 }),
      '/v1/inquiries/:id/visit': (r: Route) => visit(r),
    });
    await page.goto(DETAIL);
    await expect(page.getByRole('heading', { name: 'Details', level: 2 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Ad and website' })).toHaveCount(0);
    visit = forbidden;
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Details', level: 2 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Ad and website' })).toHaveCount(0);
    visit = serverError;
    await page.reload();
    const s = page.locator('section', { has: page.getByRole('heading', { name: 'Ad and website', level: 2 }) });
    await expect(s.getByRole('alert')).toContainText('could not be loaded');
    visit = json({ first: FIRST, latest: FIRST });
    await s.getByRole('button', { name: 'Try again' }).click();
    await expect(s).toContainText('newsletter');
    await expect(s.getByRole('heading', { level: 3 })).toHaveCount(0);
    void notFound;
  });
});
