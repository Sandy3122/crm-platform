// M11-16: Settings > Workspace > Billing in a real browser against a mocked API. The bundle with its days left, payment
// state and the renewal note near the end, the invoice table with an issued and a void row, the empty state when
// nothing is set up, a refused read, and one accessibility pass.
// Browser specs run at the milestone close, not per task. Synthetic numbers only; nothing here is a person.
import { expect, test } from './fixtures';
import { expectNoSeriousViolations } from './support/forms';
import { forbidden, json, mockApi } from './support/synthetic';

const PAGE = '/settings/workspace/billing';
const KEY = '/v1/billing';

const bundle = (over: Record<string, unknown> = {}) => ({
  id: '01900000-0000-7000-8000-b00000000001',
  term_months: 3,
  starts_on: '2030-01-01',
  ends_on: '2030-04-01',
  days_left: 12,
  payment_state: 'recorded_paid',
  ...over,
});

// the page's own date format decides the order of day and month
const MARCH_31 = /31 Mar 2030|Mar 31, 2030/;
const APRIL_1 = /1 Apr 2030|Apr 1, 2030/;

const BILLING = {
  bundle: bundle(),
  next_bundle: null,
  invoices: [
    {
      number: 1042,
      period_start: '2030-01-01',
      period_end: '2030-04-01',
      amount_minor: 450000,
      currency: 'AED',
      state: 'issued',
      issued_at: '2029-12-28T09:00:00.000Z',
    },
    {
      number: 987,
      period_start: '2029-10-01',
      period_end: '2030-01-01',
      amount_minor: 450000,
      currency: 'AED',
      state: 'void',
      issued_at: '2029-09-28T09:00:00.000Z',
    },
  ],
};

test.describe('billing', () => {
  test('shows the bundle, the days left, the payment state in words, the renewal note and the invoices', async ({ page }) => {
    await mockApi(page, { [KEY]: json(BILLING), '/v1/billing/online': forbidden });
    await page.goto(PAGE);
    await expect(page.getByRole('heading', { name: 'Billing', level: 1 })).toBeVisible();
    // the days come from the server's count, so the page reads the same whatever the browser clock says
    await expect(page.locator('[data-days-left]')).toHaveText('12 days');
    await expect(page.locator('[data-last-day]')).toHaveText(MARCH_31);
    await expect(page.locator('[data-payment="recorded_paid"]')).toContainText('Paid');
    await expect(page.locator('[data-note="renew"]')).toContainText('Ask your platform operator to renew');
    // no card field and no pay button: the operator records every payment
    const main = page.getByRole('main');
    await expect(main.getByRole('button')).toHaveCount(0);
    await expect(main.locator('input')).toHaveCount(0);

    const issued = page.locator('[data-invoice="1042"]');
    await expect(issued).toContainText('Issued');
    await expect(issued).toContainText('AED');
    // the invoice period ends on the last covered day, not on the exclusive end date
    await expect(issued).toContainText(MARCH_31);
    await expect(issued).not.toContainText(APRIL_1);
    await expect(page.locator('[data-invoice="987"]')).toHaveAttribute('data-state', 'void');
    await expect(page.locator('[data-invoice="987"]')).toContainText('Void');
  });

  test('says nothing is set up when no bundle is recorded, and a refused read says it is not permitted', async ({ page }) => {
    await mockApi(page, { [KEY]: json({ bundle: null, next_bundle: null, invoices: [] }), '/v1/billing/online': forbidden });
    await page.goto(PAGE);
    await expect(page.locator('[data-state="none"]')).toContainText('platform operator');
    await mockApi(page, { [KEY]: forbidden });
    await page.reload();
    await expect(page.locator('[data-state="not-permitted"]')).toBeVisible();
  });

  test('has no serious accessibility violation, light and left-to-right', async ({ page }) => {
    await mockApi(page, { [KEY]: json(BILLING), '/v1/billing/online': forbidden });
    await page.goto(PAGE);
    await expect(page.locator('[data-invoice="1042"]')).toBeVisible();
    await expectNoSeriousViolations(page);
  });
});
