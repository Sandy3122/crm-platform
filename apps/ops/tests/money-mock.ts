// The money calls of the ops API mocked at the network layer (M17-11 to M17-13), on top of mockOpsApi and mockBusinesses.
// Made-up businesses and made-up amounts only; no key ever appears in an answer.
import type { Page, Request } from '@playwright/test';
import { BUSINESS_A, BUSINESS_B } from './business-mock';

const day = '2026-12-20T09:00:00.000Z';
export const BUNDLE_PAID = '01900000-0000-7000-8000-0000000000c1';
export const BUNDLE_DUE = '01900000-0000-7000-8000-0000000000c2';
export const ISSUE = '01900000-0000-7000-8000-0000000000d1';

export const billing = (providerEnabled: boolean) => ({
  businessId: BUSINESS_B,
  state: 'active',
  currency: 'INR',
  bundles: [
    {
      id: BUNDLE_DUE,
      termMonths: 6,
      startsOn: '2027-04-01',
      endsOn: '2027-10-01',
      paymentState: 'recorded_unpaid',
      replacedBy: null,
      replaces: null,
      recordedAt: day,
      invoice: { number: 42, amountMinor: 3_600_000, currency: 'INR', state: 'issued' },
    },
    {
      id: BUNDLE_PAID,
      termMonths: 12,
      startsOn: '2026-04-01',
      endsOn: '2027-04-01',
      paymentState: 'recorded_paid',
      replacedBy: null,
      replaces: null,
      recordedAt: '2026-04-01T09:00:00.000Z',
      invoice: { number: 7, amountMinor: 6_000_000, currency: 'INR', state: 'issued' },
    },
  ],
  links: [],
  renewal: null,
  attention: [{ id: ISSUE, businessId: BUSINESS_B, reason: 'amount_mismatch', provider: 'razorpay', createdAt: day }],
  provider: { name: 'razorpay', chosen: false, enabled: providerEnabled },
});

export interface MoneyMock {
  sent: Request[];
}

export async function mockMoney(
  page: Page,
  opts: { providerEnabled?: boolean; slowMs?: number } = {},
): Promise<MoneyMock> {
  const sent: Request[] = [];
  const on = opts.providerEnabled ?? false;
  const problem = (status: number, code: string, errors?: { field: string; code: string }[]) => ({
    status,
    contentType: 'application/problem+json',
    body: JSON.stringify({ status, code, ...(errors ? { errors } : {}) }),
  });
  await page.route(/\/ops\/v1\/(businesses\/[^/]+\/billing|billing\/|platform\/payments)/, async (route) => {
    const req = route.request();
    sent.push(req);
    const path = new URL(req.url()).pathname.replace('/ops/v1', '');
    const method = req.method();
    const body = (method === 'POST' ? req.postDataJSON() : {}) as Record<string, unknown>;
    if (method === 'POST' && opts.slowMs) await new Promise((r) => setTimeout(r, opts.slowMs));
    if (method === 'GET' && /^\/businesses\/[^/]+\/billing$/.test(path)) return route.fulfill({ json: billing(on) });
    if (method === 'POST' && path.endsWith('/billing/bundles'))
      return route.fulfill({
        status: body.confirm ? 201 : 200,
        json: {
          applied: Boolean(body.confirm),
          termMonths: body.termMonths,
          startsOn: body.startsOn,
          endsOn: '2028-04-01',
          paymentState: body.paid ? 'recorded_paid' : 'recorded_unpaid',
          ...(body.confirm ? { bundleId: BUNDLE_DUE, invoiceNumber: 43 } : {}),
        },
      });
    if (method === 'POST' && path.endsWith('/billing/payments'))
      return route.fulfill({ status: body.confirm ? 201 : 200, json: { applied: Boolean(body.confirm), bundleId: BUNDLE_DUE } });
    if (method === 'POST' && path.endsWith('/billing/links'))
      return on
        ? route.fulfill({ status: 202, json: { linkId: ISSUE, provider: 'razorpay', state: 'requested' } })
        : route.fulfill(problem(409, 'conflict', [{ field: 'request', code: 'provider_off' }]));
    if (method === 'GET' && path.startsWith('/billing/invoices'))
      return route.fulfill({
        json: {
          items: [
            {
              businessId: BUSINESS_B,
              businessName: 'Northgate Fitness',
              number: 42,
              periodStart: '2027-04-01',
              periodEnd: '2027-10-01',
              amountMinor: 3_600_000,
              currency: 'INR',
              state: 'issued',
              issuedAt: day,
              paid: false,
            },
            {
              businessId: BUSINESS_A,
              businessName: 'Harbour Smile Studio',
              number: 41,
              periodStart: '2026-12-01',
              periodEnd: '2027-03-01',
              amountMinor: 120_000,
              currency: 'AED',
              state: 'issued',
              issuedAt: day,
              paid: true,
            },
          ],
          total: 2,
          unreadable: 0,
          complete: true,
          page: 1,
          pageSize: 50,
        },
      });
    if (method === 'GET' && path === '/billing/attention')
      return route.fulfill({
        json: {
          items: [
            {
              id: ISSUE,
              businessId: BUSINESS_B,
              businessName: 'Northgate Fitness',
              reason: 'charge_failed',
              provider: 'razorpay',
              createdAt: day,
            },
          ],
        },
      });
    if (method === 'POST' && /^\/billing\/attention\/[^/]+\/clear$/.test(path)) return route.fulfill({ status: 204 });
    if (method === 'GET' && path === '/platform/payments')
      return route.fulfill({
        json: {
          production: false,
          providers: [
            { provider: 'razorpay', enabled: on, mode: 'test', keysEntered: true, changedAt: day },
            { provider: 'stripe', enabled: false, mode: 'test', keysEntered: false, changedAt: null },
          ],
        },
      });
    if (method === 'POST' && /^\/platform\/payments\/\w+\/keys$/.test(path))
      return route.fulfill({
        json: { provider: 'stripe', enabled: false, mode: body.mode, keysEntered: true, changedAt: day },
      });
    if (method === 'POST' && /^\/platform\/payments\/\w+\/enabled$/.test(path))
      return route.fulfill({
        json: { provider: 'razorpay', enabled: body.enabled, mode: 'test', keysEntered: true, changedAt: day, changed: true },
      });
    return route.fallback();
  });
  return { sent };
}
