// UI1-05: Settings > Lead settings > Referrers in a real browser against a mocked API: the list (ids only, so each
// row names its type and links to the record), retire and reactivate (If-Match, Idempotency-Key, CSRF, body), the
// refusal in words, the designed states and axe in light, dark and right-to-left. Synthetic data only.
import { byMethod, expect, expectWrite, recordWrites, test } from './fixtures';
import { DIRS, expectNoSeriousViolations, SCHEMES, themedPage } from './support/forms';
import { forbidden, id, json, mockApi, page1, refuse } from './support/synthetic';

const PAGE = '/settings/lead-settings/referrers';
const ref = (n: number, over: Record<string, unknown> = {}) => ({
  id: id('contact', 80 + n),
  contact_id: id('contact', n),
  company_id: null,
  status: 'active',
  version: 3,
  ...over,
});
const COMPANY_REF = ref(2, { contact_id: null, company_id: id('company', 2), version: 5 });
const RETIRED = ref(3, { status: 'retired', version: 7 });
const ROWS = [RETIRED, ref(1), COMPANY_REF];

const referrersApi = (reply = json({ id: id('contact', 81), version: 4 })) =>
  recordWrites(byMethod({ GET: page1(ROWS), PATCH: reply }));

test.describe('referrers', () => {
  test('lists active referrers first with their type, a link to the record and a count', async ({ page }) => {
    await mockApi(page, { '/v1/referrers': referrersApi() });
    await page.goto(PAGE);
    await expect(page.getByRole('heading', { name: 'Referrers', level: 1 })).toBeVisible();
    const rows = page.getByRole('table', { name: 'Referrers' }).getByRole('row');
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(1)).toContainText('Contact');
    await expect(rows.nth(1).getByRole('link', { name: 'Open contact' })).toHaveAttribute('href', `/contacts/${id('contact', 1)}`);
    await expect(rows.nth(2).getByRole('link', { name: 'Open company' })).toHaveAttribute('href', `/companies/${id('company', 2)}`);
    await expect(rows.nth(3)).toContainText('Retired');
    await expect(page.getByRole('heading', { name: 'Referrers', level: 1 }).locator('..').getByText('3')).toBeVisible();
    await expect(page.getByText('Adding a referrer is not available here yet')).toBeVisible();
  });

  test('retire sends If-Match with the row version and {status:"retired"}; reactivate sends "active"', async ({ page }) => {
    const api = referrersApi();
    await mockApi(page, { '/v1/referrers': api, '/v1/referrers/:id': api });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Retire this contact as a referrer' }).click();
    await expect.poll(() => api.sent.length).toBe(1);
    expectWrite(api.sent[0], {
      method: 'PATCH',
      path: `/v1/referrers/${ref(1).id}`,
      ifMatch: '"3"',
      body: { status: 'retired' },
    });
    await page.getByRole('button', { name: 'Reactivate this contact as a referrer' }).click();
    await expect.poll(() => api.sent.length).toBe(2);
    expectWrite(api.sent[1], {
      method: 'PATCH',
      path: `/v1/referrers/${RETIRED.id}`,
      ifMatch: '"7"',
      body: { status: 'active' },
    });
  });

  test('a refused change is said in words under the button and the row stays', async ({ page }) => {
    const api = referrersApi(refuse(409, 'referrer_conflict', 'This referrer cannot change right now.'));
    await mockApi(page, { '/v1/referrers': api, '/v1/referrers/:id': api });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Retire this company as a referrer' }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByRole('table', { name: 'Referrers' }).getByRole('row')).toHaveCount(4);
  });

  test('empty: says what the place is for', async ({ page }) => {
    await mockApi(page, { '/v1/referrers': page1([]) });
    await page.goto(PAGE);
    await expect(page.locator('[data-state="empty"]')).toContainText('No referrers yet');
  });

  test('without permission the page shows the not-permitted state', async ({ page }) => {
    await mockApi(page, { '/v1/referrers': forbidden });
    await page.goto(PAGE);
    await expect(page.locator('[data-state="forbidden"], [data-state="not-permitted"]').first()).toBeVisible();
  });
});

for (const scheme of SCHEMES) {
  for (const dir of DIRS) {
    test(`referrers: ${scheme} ${dir}`, async ({ browser }) => {
      const { context, page } = await themedPage(browser, scheme, dir);
      await mockApi(page, { '/v1/referrers': referrersApi() });
      await page.goto(PAGE);
      await expect(page.getByRole('table', { name: 'Referrers' })).toBeVisible();
      await expectNoSeriousViolations(page);
      await context.close();
    });
  }
}
