// M17-14: "Pay online" on Settings > Billing in a real browser against a mocked API. Pay now asks for a link and the
// provider's page opens in a new tab (no card field ever appears here); with the provider off the refusal is said in
// words; a person without `billing.pay` (403) sees none of it. Browser specs run at the milestone close, not per task.
// Synthetic numbers only; nothing here is a person.
import type { Route } from '@playwright/test';
import { expect, test } from './fixtures';
import { expectNoSeriousViolations } from './support/forms';
import { forbidden, json, mockApi } from './support/synthetic';

const PAGE = '/settings/workspace/billing';
const BUNDLE = '01900000-0000-7000-8000-b00000000002';
const PAGE_URL = 'https://pay.example.invalid/link/abc';

const BILLING = {
  bundle: {
    id: '01900000-0000-7000-8000-b00000000001',
    term_months: 3,
    starts_on: '2030-01-01',
    ends_on: '2030-04-01',
    days_left: 12,
    payment_state: 'recorded_paid',
  },
  next_bundle: { id: BUNDLE, term_months: 3, starts_on: '2030-04-01', ends_on: '2030-07-01', payment_state: 'recorded_unpaid' },
  invoices: [
    {
      number: 1043,
      period_start: '2030-04-01',
      period_end: '2030-07-01',
      amount_minor: 450000,
      currency: 'AED',
      state: 'issued',
      issued_at: '2030-03-28T09:00:00.000Z',
    },
  ],
};

const online = (over: Record<string, unknown> = {}) => ({
  provider: { name: 'stripe', enabled: true },
  links: [],
  renewal: null,
  ...over,
});
const link = { id: '01900000-0000-7000-8000-c00000000001', bundle_id: BUNDLE, state: 'open', url: PAGE_URL, created_at: '2030-03-20T09:00:00.000Z' };
const refused = (code: string) => (route: Route) =>
  route.fulfill({
    status: 409,
    contentType: 'application/problem+json',
    body: JSON.stringify({ status: 409, code: 'payment_refused', title: 'Refused', errors: [{ field: 'request', code }] }),
  });

test.describe('pay online', () => {
  test('pay now asks for a link, then the provider page opens in a new tab; no card field; no axe violation', async ({ page }) => {
    let paid = false;
    await mockApi(page, {
      '/v1/billing': json(BILLING),
      '/v1/billing/online': (route) => route.fulfill({ json: online(paid ? { links: [link] } : {}) }),
      '/v1/billing/bundles/:id/pay': (route) => {
        paid = true;
        return route.fulfill({ status: 202, json: { link: { ...link, state: 'requested', url: null } } });
      },
    });
    await page.goto(PAGE);
    await expect(page.locator(`[data-pay="${BUNDLE}"]`)).toContainText(/AED\s?4,500\.00/);
    await page.getByRole('button', { name: 'Pay now' }).click();
    const open = page.getByRole('link', { name: /Open the payment page/ });
    await expect(open).toHaveAttribute('href', PAGE_URL);
    await expect(open).toHaveAttribute('target', '_blank');
    await expect(open).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(page.getByRole('main').locator('input:not([type="checkbox"])')).toHaveCount(0);
    await expectNoSeriousViolations(page);
  });

  test('with the provider off, pay and renewal refusals are said in words', async ({ page }) => {
    await mockApi(page, {
      '/v1/billing': json(BILLING),
      '/v1/billing/online': json(online({ provider: { name: 'stripe', enabled: false } })),
      '/v1/billing/bundles/:id/pay': refused('provider_off'),
      '/v1/billing/renewal': refused('provider_off'),
    });
    await page.goto(PAGE);
    await page.getByRole('button', { name: 'Pay now' }).click();
    await expect(page.getByRole('alert').first()).toContainText('Online payment is switched off');
    await page.getByRole('switch', { name: 'Renew automatically' }).click({ force: true });
    await expect(page.locator('[data-renewal] [role="alert"]')).toContainText('Online payment is switched off');
  });

  test('without billing.pay the section is not there', async ({ page }) => {
    await mockApi(page, { '/v1/billing': json(BILLING), '/v1/billing/online': forbidden });
    await page.goto(PAGE);
    await expect(page.getByRole('heading', { name: 'Billing', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Pay online' })).toHaveCount(0);
  });

  test('a failed read (not 403) says so, and Try again reads again', async ({ page }) => {
    let calls = 0;
    await mockApi(page, {
      '/v1/billing': json(BILLING),
      '/v1/billing/online': (route) => {
        calls += 1;
        return calls <= 3
          ? route.fulfill({ status: 500, contentType: 'application/problem+json', body: '{"status":500,"code":"internal"}' })
          : route.fulfill({ json: online() });
      },
    });
    await page.goto(PAGE);
    await expect(page.getByRole('alert')).toContainText('could not be loaded');
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('button', { name: 'Pay now' })).toBeVisible();
  });

  test('screenshots (local review only, git-ignored)', async ({ page }) => {
    await mockApi(page, {
      '/v1/billing': json(BILLING),
      '/v1/billing/online': json(
        online({
          renewal: {
            state: 'active',
            term_months: 3,
            amount_minor: 450000,
            currency: 'AED',
            url: null,
            last_charged_at: null,
            cancelled_at: null,
          },
        }),
      ),
    });
    for (const look of [
      { name: 'light', scheme: 'light' as const, locale: 'en' },
      { name: 'dark', scheme: 'dark' as const, locale: 'en' },
      { name: 'rtl', scheme: 'light' as const, locale: 'ar' },
    ]) {
      await page.emulateMedia({ colorScheme: look.scheme });
      await page.addInitScript((l) => localStorage.setItem('crm-locale', l), look.locale);
      await page.goto(PAGE);
      await page.getByRole('button', { name: 'Pay now' }).waitFor();
      await page.screenshot({ path: `screenshots/billing-pay-${look.name}.png`, fullPage: true });
    }
  });
});
