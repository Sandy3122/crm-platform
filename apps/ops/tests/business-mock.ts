// The business calls of the ops API mocked at the network layer (M17-06, M17-07), on top of mockOpsApi. Made-up businesses
// only. Registered after mockOpsApi, so these handlers run first and hand everything else on with route.fallback().
import type { Page, Request } from '@playwright/test';

export const BUSINESS_A = '01900000-0000-7000-8000-0000000000a1';
export const BUSINESS_B = '01900000-0000-7000-8000-0000000000b2';

const row = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  readable: true as const,
  id,
  name,
  countryCode: 'AE',
  state: 'active',
  mode: 'normal',
  kind: 'standard',
  planCode: 'plan1',
  staffSeatsUsed: 4,
  locationsUsed: 2,
  bundleEndsOn: '2027-03-31',
  decisionDue: false,
  createdAt: '2026-11-02T08:00:00.000Z',
  ...extra,
});

export const ROWS = [
  row(BUSINESS_A, 'Harbour Smile Studio'),
  row(BUSINESS_B, 'Northgate Fitness', {
    countryCode: 'IN',
    state: 'suspended',
    planCode: 'plan2',
    decisionDue: true,
    bundleEndsOn: '2026-11-30',
  }),
];

export interface BusinessMock {
  /** every business request the page sent */
  sent: Request[];
}

export async function mockBusinesses(
  page: Page,
  opts: { rows?: typeof ROWS; listStatus?: number; createProblem?: { status: number; body: unknown } } = {},
): Promise<BusinessMock> {
  const sent: Request[] = [];
  const rows = opts.rows ?? ROWS;
  await page.route('**/ops/v1/businesses**', async (route) => {
    const req = route.request();
    sent.push(req);
    const url = new URL(req.url());
    const path = url.pathname.replace('/ops/v1', '');
    const method = req.method();
    const isList = method === 'GET' && path === '/businesses';
    const isSearch = method === 'POST' && path === '/businesses/search';
    if (isList || isSearch) {
      if (opts.listStatus)
        return route.fulfill({ status: opts.listStatus, json: { status: opts.listStatus, code: 'internal_error' } });
      const body = isSearch ? (req.postDataJSON() as { q?: string; state?: string }) : {};
      const q = (body.q ?? '').toLowerCase();
      const state = isSearch ? body.state : url.searchParams.get('state');
      const items = rows.filter((r) => (!q || r.name.toLowerCase().includes(q)) && (!state || r.state === state));
      return route.fulfill({ json: { items, total: items.length, more: false, page: 1, pageSize: 25 } });
    }
    if (method === 'GET' && path === '/businesses/options')
      return route.fulfill({
        json: {
          countries: [
            { code: 'AE', timeZone: 'Asia/Dubai', currency: 'AED' },
            { code: 'IN', timeZone: 'Asia/Kolkata', currency: 'INR' },
          ],
          plans: ['plan1', 'plan2', 'plan3'],
          startingPlan: 'plan1',
        },
      });
    if (method === 'POST' && path === '/businesses') {
      if (opts.createProblem)
        return route.fulfill({
          status: opts.createProblem.status,
          contentType: 'application/problem+json',
          body: JSON.stringify(opts.createProblem.body),
        });
      return route.fulfill({ status: 201, json: { businessId: BUSINESS_A } });
    }
    if (method === 'POST' && path === '/businesses/test')
      return route.fulfill({ status: 201, json: { businessId: BUSINESS_B, made: true } });
    const one = /^\/businesses\/([^/]+)$/.exec(path);
    if (method === 'GET' && one) {
      const found = rows.find((r) => r.id === one[1]);
      if (!found)
        return route.fulfill({ status: 404, contentType: 'application/problem+json', body: '{"status":404,"code":"not_found"}' });
      return route.fulfill({
        json: {
          business: {
            ...found,
            staffSeatLimit: 10,
            locationLimit: 3,
            stateChangedAt: '2026-11-02T08:00:00.000Z',
            suspendedAt: found.state === 'suspended' ? '2026-12-01T08:00:00.000Z' : null,
            decisionDueOn: found.decisionDue ? '2026-12-15' : null,
            maintenanceSince: null,
            bundle: { startsOn: '2026-04-01', endsOn: found.bundleEndsOn, termMonths: 12, paymentState: 'recorded_paid' },
            decisionDueReasons: found.decisionDue ? ['bundle_ended'] : [],
          },
          recentActions: [
            {
              at: '2026-11-02T08:00:00.000Z',
              action: 'business.create',
              result: 'done',
              resultCode: null,
              operatorId: '01900000-0000-7000-8000-00000000b001',
              operatorRole: 'support',
              reasonCode: 'new_customer',
              ticket: 'OPS-12',
            },
          ],
        },
      });
    }
    if (method === 'POST' && /^\/businesses\/[^/]+\/invite$/.test(path)) return route.fulfill({ status: 202, json: {} });
    return route.fallback();
  });
  return { sent };
}
