// Synthetic answers and a small mock of the report routes for the Reports spec (M7-13). Invented ids and numbers only.
// Every funnel row also carries a `revenue` key, like an answer from a caller who may see revenue would: the screen
// must never show it, so the spec looks for this sentinel amount anywhere on the page.
import type { Page, Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import { type Answer, id, inquiry, json, location, mockApi, page1 } from './synthetic';

type S = components['schemas'];

export const MARINA = location({ id: id('location', 1), name: 'Test Location Marina' });
export const DEIRA = location({ id: id('location', 2), name: 'Test Location Deira' });
/** a Location the lookup does not list */
export const GONE = id('location', 9);
export const REVENUE = 987654;
/** two hours ago, so "Data as of 2 hours ago" reads as it would in use */
export const AS_OF = new Date(Date.now() - 2 * 3_600_000).toISOString();
export const RANGE = '/reports?from=2030-01-01&to=2030-03-01';

const money = { AED: REVENUE };

export const funnelRow = (over: Partial<S['FunnelRow']> = {}): S['FunnelRow'] => ({
  period: '2030-03-01',
  location_id: MARINA.id,
  inquiries: 12,
  booked: 7,
  attended: 0,
  pending: false,
  revenue: money,
  ...over,
});

export const FUNNEL: S['FunnelReport'] = {
  data_as_of: AS_OF,
  data: [
    funnelRow({ period: '2030-01-01', inquiries: 10, booked: 6, attended: 4 }),
    funnelRow({ period: '2030-02-01', inquiries: 8, booked: 5, attended: 3 }),
    funnelRow({ period: '2030-03-01', inquiries: 12, booked: 7, attended: 5, pending: true }),
    funnelRow({ period: '2030-03-01', location_id: DEIRA.id, inquiries: 3, booked: 0, attended: 0 }),
    funnelRow({ period: '2030-02-01', location_id: GONE, inquiries: 2, booked: 1, attended: 1 }),
  ],
};

const steps = (inquiries: number, booked: number, attended: number): S['StepCounts'] => ({
  inquiries,
  booked,
  attended,
});

export const sourceRow = (over: Partial<S['FunnelBySourceRow']> = {}): S['FunnelBySourceRow'] =>
  ({
    period: '2030-03-01',
    location_id: MARINA.id,
    source_category: 'meta_ads',
    activity: steps(6, 4, 3),
    captured: steps(5, 3, 2),
    imported: steps(1, 1, 1),
    cohort: steps(6, 5, 4),
    maturity_months: 0,
    rule_versions: [1],
    pending: false,
    revenue: money,
    ...over,
  }) as S['FunnelBySourceRow'];

export const BY_SOURCE: S['FunnelBySourceReport'] = {
  data_as_of: AS_OF,
  data: [
    sourceRow({ period: '2030-02-01', source_category: 'website', activity: steps(4, 2, 1), cohort: steps(4, 3, 2), maturity_months: 1 }),
    sourceRow(),
    sourceRow({ source_category: null, activity: steps(2, 1, 0), cohort: steps(2, 1, 0), pending: true }),
    sourceRow({ source_category: 'walk_in', activity: steps(1, 1, 1), cohort: steps(1, 1, 1) }),
  ],
};

/** The Inquiries of a cell, three of them in two pages (cursor-1 holds the last). */
export const CELL_ONE = inquiry(1, { stage_id: id('stage', 1) });
export const CELL_TWO = inquiry(2, { stage_id: id('stage', 2), outcome: 'won' });
export const CELL_THREE = inquiry(3, { stage_id: id('stage', 1) });

/** An answer that keeps the query string of every request it sees. */
export function seen(inner: Answer): Answer & { queries: URLSearchParams[] } {
  const queries: URLSearchParams[] = [];
  const answer = (route: Route) => {
    queries.push(new URL(route.request().url()).searchParams);
    return inner(route);
  };
  return Object.assign(answer, { queries });
}

/** Two pages of a cell: the first two Inquiries, then the third. Each belongs to the Location that was asked for. */
export const cellPages: Answer = (route) => {
  const query = new URL(route.request().url()).searchParams;
  const cursor = query.get('cursor');
  const place = query.get('location_id') ?? MARINA.id;
  const mine = (row: S['Inquiry']): S['Inquiry'] => ({ ...row, location_id: place });
  return route.fulfill({
    json: cursor
      ? { data: [mine(CELL_THREE)], next_cursor: null }
      : { data: [mine(CELL_ONE), mine(CELL_TWO)], next_cursor: 'cursor-1' },
  });
};

export async function mockReports(page: Page, over: Record<string, Answer> = {}): Promise<void> {
  await mockApi(page, {
    '/v1/locations': page1([MARINA, DEIRA]),
    '/v1/reports/funnel': json(FUNNEL),
    '/v1/reports/funnel-by-source': json(BY_SOURCE),
    '/v1/reports/funnel/cells': cellPages,
    ...over,
  });
}
