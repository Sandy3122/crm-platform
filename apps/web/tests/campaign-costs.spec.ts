// M16-16 (web part): the campaign costs under the campaign report, in a real browser against a mocked API. What can hurt: a
// wrong or rounded sum, two currencies added together, 0 or infinity where a dash belongs, a typed amount that overwrites
// another person's unseen, a person without `tracking.manage` who can type, a cost shown for one Location as if it were
// its own. Five tests (owner's budget); screenshots stay on this machine (apps/web/screenshots, git-ignored). Synthetic data.
import type { Page, Route } from '@playwright/test';
import type { components } from '../src/api/schema.gen';
import { expect, expectWrite, recordWrites, test } from './fixtures';
import { mockReports, RANGE } from './support/reports';
import { type Answer, forbidden, json, refuse } from './support/synthetic';

type S = components['schemas'];
const SHOTS = 'screenshots';
const FIELD = '01900000-0000-7000-8000-fe0000000001';
const SPRING = 'spring_offer';
const OLD = 'old_offer';
const QUIET = 'quiet_offer';
const GONE = 'gone_offer';
const counts = (leads: number, qualified: number) => ({ leads, qualified, booked: 0, visited: 0, customers: 0 });
const option = (option_id: string, label: string, n: ReturnType<typeof counts>, retired = false) => ({
  kind: 'option' as const,
  option_id,
  label,
  retired,
  ...n,
});
const REPORT = (marked = true): S['CampaignReport'] => ({
  data_as_of: new Date(Date.now() - 3_600_000).toISOString(),
  omitted: false,
  field: { id: FIELD, label: 'Campaign' },
  qualified_marked: marked,
  total: counts(130, 40),
  data: [
    option(SPRING, 'Spring offer', counts(100, 40)),
    option(OLD, 'Old offer', counts(30, 0), true),
    option(QUIET, 'Quiet offer', counts(0, 0)),
  ],
});
const cost = (id: number, option_id: string, month: string, currency: string, amount_minor: number, version = 1): S['CampaignCost'] => ({
  id: `01900000-0000-7000-8000-fc00000000${String(id).padStart(2, '0')}`,
  option_id,
  month,
  currency,
  amount_minor,
  version,
  option_retired: option_id !== SPRING && option_id !== QUIET,
});
// Spring: two months in AED (exact sum 1,000.01) and one in INR; Old (retired): AED; a choice taken out of the field: AED
const COSTS = [
  cost(1, SPRING, '2030-01-01', 'AED', 50_000),
  cost(2, SPRING, '2030-02-01', 'AED', 50_001),
  cost(3, SPRING, '2030-01-01', 'INR', 300_000),
  cost(4, OLD, '2030-03-01', 'AED', 9_000),
  cost(5, GONE, '2030-02-01', 'AED', 4_400),
];
const list = (data: S['CampaignCost'][]): Answer => json({ omitted: false, field_offered: true, data });

async function open(page: Page, over: Record<string, Answer> = {}, marked = true): Promise<void> {
  await mockReports(page, {
    '/v1/reports/campaigns/groups': json({ data: [{ field_id: FIELD, label: 'Campaign', url_names: ['utm_campaign'] }] }),
    '/v1/reports/campaigns': json(REPORT(marked)),
    '/v1/reports/campaigns/costs': list(COSTS),
    '/v1/tracking/url-values': json({ data: [] }),
    ...over,
  });
  await page.goto(RANGE);
}
const part = (page: Page) => page.locator('[data-part="campaign-costs"]');
const cells = async (page: Page, row: string, n = 0): Promise<string[]> =>
  (await part(page).locator(`tr[data-row="${row}"]`).nth(n).locator('th, td').allInnerTexts()).map((x) =>
    x.trim().replace(/\s+/g, ' '),
  );

test.describe('the campaign costs', () => {
  test('exact sums per currency, never added together; a dash for no cost or no count; retired and removed choices stay; read only without the right', async ({ page }) => {
    await open(page, { '/v1/tracking/url-values': forbidden });
    await expect(part(page).getByRole('table')).toBeVisible();
    // Total: AED 1,000.01 + 90.00 + 44.00 over the leads of the choices with an AED cost (Spring 100 + Old 30); INR alone
    const total = await cells(page, 'cost-total');
    expect(total[1]).toMatch(/AED\s?1,134\.01.*₹\s?3,000\.00|AED\s?1,134\.01.*INR\s?3,000\.00/);
    // per lead: only the choices still offered (AED 1,090.01 / 130 leads), never the choice no longer offered
    expect(total[2]).toMatch(/8\.38/);
    const spring = await cells(page, 'cost-option', 0);
    expect(spring[0]).toBe('Spring offer');
    expect(spring[1]).toMatch(/1,000\.01/);
    expect(spring[2]).toMatch(/10\.00/); // AED 1,000.01 / 100
    expect(spring[3]).toMatch(/25\.00/); // AED 1,000.01 / 40
    // Old offer: a cost, no qualified lead: a dash, never 0 or infinity
    const old = await cells(page, 'cost-option', 1);
    expect(old[3]).toContain('—');
    expect(old.join(' ')).not.toMatch(/∞|Infinity|NaN/);
    // Quiet offer: nothing typed: all dashes
    expect((await cells(page, 'cost-option', 2)).slice(1).every((c) => c.startsWith('—'))).toBe(true);
    // a choice taken out of the field keeps its amount, and is named as such
    expect(await cells(page, 'cost-removed')).toEqual(expect.arrayContaining(['Choice no longer offered']));
    // no right to type: no button
    await expect(part(page).getByRole('button', { name: 'Type costs' })).toHaveCount(0);
    await expect(part(page)).toContainText('leaves out choices no longer offered');
    await part(page).screenshot({ path: `${SHOTS}/campaign-costs-light.png` });
  });

  test('typing sends whole minor units with the version read, a new row without one, and an emptied box removes with If-Match', async ({ page }) => {
    const writes = recordWrites(list(COSTS));
    const removes = recordWrites(json({}), [(r: Route) => r.fulfill({ status: 204, body: '' })]);
    await open(page, { '/v1/reports/campaigns/costs': writes, '/v1/reports/campaigns/costs/:id': removes });
    await part(page).getByRole('button', { name: 'Type costs' }).click();
    const form = part(page).locator('form');
    await form.getByRole('button', { name: /Month/ }).click();
    await page.getByRole('option', { name: /January 2030/ }).click();
    await form.getByRole('textbox', { name: 'Currency' }).fill('AED');
    await form.getByRole('textbox', { name: /^Spring offer,/ }).fill('600.50');
    await form.getByRole('textbox', { name: /^Quiet offer,/ }).fill('12');
    await form.getByRole('button', { name: 'Save costs' }).click();
    await expect(form).toHaveCount(0);
    expectWrite(writes.sent[0], {
      method: 'PUT',
      path: '/v1/reports/campaigns/costs',
      body: {
        field_id: FIELD,
        month: '2030-01-01',
        rows: [
          { option_id: SPRING, currency: 'AED', amount_minor: 60_050, version: 1 },
          { option_id: QUIET, currency: 'AED', amount_minor: 1_200, version: null },
        ],
      },
    });
    // February: emptying Spring's box removes that one amount, with its version
    await part(page).getByRole('button', { name: 'Type costs' }).click();
    await form.getByRole('button', { name: /Month/ }).click();
    await page.getByRole('option', { name: /February 2030/ }).click();
    await form.getByRole('textbox', { name: 'Currency' }).fill('AED');
    await form.getByRole('textbox', { name: /^Spring offer,/ }).fill('');
    await form.getByRole('button', { name: 'Save costs' }).click();
    await expect(form).toHaveCount(0);
    expectWrite(removes.sent[0], { method: 'DELETE', path: `/v1/reports/campaigns/costs/${COSTS[1]?.id}`, ifMatch: '"1"' });
    expect(writes.sent).toHaveLength(1);
  });

  test('when someone else changed an amount meanwhile, the form shows what they typed and the person chooses', async ({ page }) => {
    let now = COSTS;
    const theirs = [cost(1, SPRING, '2030-01-01', 'AED', 70_000, 2), ...COSTS.slice(1)];
    let refusals = 0;
    const answer: Answer = (route) => {
      if (route.request().method() === 'GET') return list(now)(route);
      refusals += 1;
      if (refusals === 1) {
        now = theirs; // the other person saved first
        return refuse(412, 'precondition_failed', 'The record changed since you read it')(route);
      }
      return json({ data: [] })(route);
    };
    const writes = recordWrites(answer);
    await open(page, { '/v1/reports/campaigns/costs': writes });
    await part(page).getByRole('button', { name: 'Type costs' }).click();
    const form = part(page).locator('form');
    await form.getByRole('button', { name: /Month/ }).click();
    await page.getByRole('option', { name: /January 2030/ }).click();
    await form.getByRole('textbox', { name: 'Currency' }).fill('AED');
    await form.getByRole('textbox', { name: /^Spring offer,/ }).fill('650');
    await form.getByRole('button', { name: 'Save costs' }).click();
    const alert = form.locator('[data-state="conflict"]');
    await expect(alert).toContainText('Someone else changed these costs');
    await expect(alert).toContainText(/Spring offer:\s*AED\s?700\.00/);
    // what the person typed is still in the box; "Save mine" sends it with the version the other person made
    await expect(form.getByRole('textbox', { name: /^Spring offer,/ })).toHaveValue('650');
    await alert.getByRole('button', { name: 'Save mine' }).click();
    await expect(form).toHaveCount(0);
    const body = writes.sent.filter((w) => w.method === 'PUT').map((w) => w.body as { rows: unknown });
    expect(body).toHaveLength(2);
    expect(body.at(-1)?.rows).toEqual([{ option_id: SPRING, currency: 'AED', amount_minor: 65_000, version: 2 }]);
  });

  test('costs are for the whole business: one Location shows a sentence instead; dark, right to left, on a phone', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
    await open(page);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(part(page).getByRole('table')).toBeVisible();
    await part(page).screenshot({ path: `${SHOTS}/campaign-costs-dark-rtl-phone.png` });
    const section = page.locator('section', { has: page.getByRole('heading', { level: 2, name: /Campaigns|حملات/ }) }).first();
    await section.getByRole('button', { name: /Location/ }).click();
    await page.getByRole('option', { name: 'Test Location Deira' }).click();
    await expect(page.locator('[data-note="campaign-cost-locations"]')).toBeVisible();
    await expect(part(page)).toHaveCount(0);
  });

  test('typing in one month is kept while looking at another, saving sends only the month shown, and focus goes where the person works', async ({ page }) => {
    const writes = recordWrites(list(COSTS), [json({ data: [cost(6, QUIET, '2030-01-01', 'AED', 1_000, 1)] })]);
    await open(page, { '/v1/reports/campaigns/costs': writes });
    const opener = part(page).getByRole('button', { name: 'Type costs' });
    await opener.click();
    const form = part(page).locator('form');
    const month = form.getByRole('button', { name: /Month/ });
    await expect(month).toBeFocused();
    await expect(part(page).locator('p[role="status"].sr-only')).toHaveText('The form to type costs is open.');
    await month.click();
    await page.getByRole('option', { name: /January 2030/ }).click();
    await form.getByRole('textbox', { name: /^Quiet offer, January 2030, AED/ }).fill('ten');
    await form.getByRole('button', { name: 'Save costs' }).click();
    await expect(form.getByRole('textbox', { name: /^Quiet offer,/ })).toBeFocused();
    await expect(writes.sent).toHaveLength(0);
    await form.getByRole('textbox', { name: /^Quiet offer,/ }).fill('10');
    await month.click();
    await page.getByRole('option', { name: /March 2030/ }).click();
    await form.getByRole('textbox', { name: /^Spring offer, March 2030, AED/ }).fill('5');
    await month.click();
    await page.getByRole('option', { name: /January 2030/ }).click();
    await expect(form.getByRole('textbox', { name: /^Quiet offer,/ })).toHaveValue('10');
    await expect(form.locator('[data-state="elsewhere"]')).toContainText('not saved yet');
    await form.screenshot({ path: `${SHOTS}/campaign-costs-form.png` });
    await form.getByRole('button', { name: 'Save costs' }).click();
    // only January went; March is still typed and the form says so
    await expect(form.getByRole('textbox', { name: /^Quiet offer,/ })).toHaveValue('10.00');
    await expect(form.locator('[data-state="elsewhere"]')).toContainText('not saved yet');
    expect(writes.sent).toHaveLength(1);
    expect((writes.sent[0]?.body as { month: string; rows: unknown[] }).month).toBe('2030-01-01');
    expect((writes.sent[0]?.body as { rows: unknown[] }).rows).toEqual([
      { option_id: QUIET, currency: 'AED', amount_minor: 1_000, version: null },
    ]);
    await month.click();
    await page.getByRole('option', { name: /March 2030/ }).click();
    await expect(form.getByRole('textbox', { name: /^Spring offer,/ })).toHaveValue('5');
    await expect(form.locator('[data-state="elsewhere"]')).toHaveText('');
    await form.getByRole('button', { name: 'Cancel' }).click();
    await expect(opener).toBeFocused();
  });
});
