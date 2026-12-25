// Synthetic answers and a small mock of the report routes for the Reports spec (M7-13). Invented ids and numbers only.
// Every funnel row also carries a `revenue` key, like an answer from a caller who may see revenue would: the screen
// must never show it, so the spec looks for this sentinel amount anywhere on the page.
import type { Page, Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import { type Answer, id, inquiry, json, list, location, mockApi, page1 } from './synthetic';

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

/* ---- M7-14: outcomes, the referral report, queues and workflow runs ---- */

export const outcomeRow = (over: Partial<S['OutcomeRow']> = {}): S['OutcomeRow'] =>
  ({
    period: '2030-03-01',
    location_id: MARINA.id,
    total: 20,
    open: 8,
    won: 7,
    lost: 5,
    lost_by: { explicit: 2, inactivity: 2, automation: 1 },
    rule_versions: [1, 2],
    pending: false,
    revenue: money,
    ...over,
  }) as S['OutcomeRow'];

/** Marina only, so the older sections' checks about Locations stay true. */
export const OUTCOMES: S['OutcomeReport'] = {
  data_as_of: AS_OF,
  data: [
    outcomeRow({ period: '2030-02-01', total: 15, open: 0, won: 9, lost: 6, lost_by: { explicit: 6, inactivity: 0, automation: 0 }, rule_versions: [] }),
    outcomeRow({ pending: true }),
  ],
};

/** Referrers are ids with no name. Two are real, one row is "no referrer". */
export const REF_A = id('contact', 71);
export const REF_B = id('contact', 72);
export const REF_C = id('contact', 73);
/** the one referrer the answer names (the viewer may read its Contact); synthetic */
export const REF_C_NAME = 'Dana Synthetic Referrer';
/** a finished month for the referral tests, whatever day they run on */
export const REF_MONTH = '2025-11-01';
export const REF_URL = `${RANGE}&month=${REF_MONTH}`;
const kinds = (n: number, e: number) => ({ new: n, existing: e });

export const referralReport = (over: Partial<S['ReferralReport']> = {}): S['ReferralReport'] => ({
  month: REF_MONTH,
  closed: false,
  data_as_of: AS_OF,
  data: [
    { referrer_id: REF_A, enquiries: kinds(5, 2), booked: kinds(3, 1), attended: kinds(2, 1), revenue: money },
    { referrer_id: null, enquiries: kinds(9, 4), booked: kinds(4, 2), attended: kinds(1, 0) },
    { referrer_id: REF_B, enquiries: kinds(1, 0), booked: kinds(0, 0), attended: kinds(0, 0) },
    {
      referrer_id: REF_C,
      referrer_name: REF_C_NAME,
      enquiries: kinds(2, 0),
      booked: kinds(1, 0),
      attended: kinds(1, 0),
    },
  ] as S['ReferralRow'][],
  adjustments: [
    { source_month: '2025-09-01', referrer_id: REF_B, step: 'booked', patient_kind: 'existing', delta: -1 },
    { source_month: '2025-10-01', referrer_id: REF_A, step: 'enquiries', patient_kind: 'new', delta: 1 },
  ],
  ...over,
});

export const QUEUES_AT = new Date(Date.now() - 60_000).toISOString();
const queue = (over: Partial<S['QueueEntry']> & { key: string }): S['QueueEntry'] => ({
  status: 'ok',
  count: 3,
  capped: false,
  oldest_at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  path: null,
  ...over,
});

export const QUEUES: S['QueuesReport'] = {
  data_as_of: QUEUES_AT,
  data: [
    queue({ key: 'needs_attention', count: 4, path: '/v1/integrations/unite/attention?state=open' }),
    queue({ key: 'missing', count: 100, capped: true, path: '/v1/integrations/unite/attention?state=open' }),
    queue({ key: 'lead_attention', count: 0, oldest_at: null, path: '/v1/integrations/lead-attention' }),
    queue({ key: 'unresolved_identity', count: 2, oldest_at: new Date(Date.now() - 2 * 3_600_000).toISOString(), path: '/v1/conversations?held=true' }),
    queue({ key: 'import_review', status: 'not_available', count: null, oldest_at: null }),
  ],
};

export const workflowRow = (over: Partial<S['WorkflowRunRow']> = {}): S['WorkflowRunRow'] => ({
  period: '2030-03-01',
  workflow_id: id('deal', 1),
  workflow_name: 'Test reminder flow',
  workflow_version: 2,
  state: 'completed',
  reason: null,
  origin: 'automation',
  chain_depth: 0,
  runs: 40,
  ...over,
});

export const WORKFLOWS: S['WorkflowRunReport'] = {
  data_as_of: QUEUES_AT,
  truncated: false,
  retained_from: '2029-02-01',
  data: [
    workflowRow({ period: '2030-02-01', workflow_version: 1, runs: 12 }),
    workflowRow(),
    workflowRow({ chain_depth: 1, runs: 2 }),
    workflowRow({ state: 'exited', reason: 'cancelled_by_publish', origin: 'user', runs: 3 }),
    workflowRow({ workflow_id: id('deal', 2), workflow_name: null, state: 'waiting', origin: 'integration', runs: 5 }),
  ],
};

/* ---- M7-18: where leads came from (ads), lost leads, what was done and who started it ---- */

export const CAMPAIGN_A = '120210000000000001';
export const ADSET_A = '120220000000000002';
export const AD_A = '120230000000000003';
export const CAMPAIGN_B = '120210000000000011';

export const attributionRow = (over: Partial<S['AttributionRow']> = {}): S['AttributionRow'] =>
  ({
    period: '2030-03-01',
    location_id: MARINA.id,
    campaign_id: CAMPAIGN_A,
    adset_id: ADSET_A,
    ad_id: AD_A,
    activity: steps(6, 4, 3),
    cohort: steps(7, 5, 2),
    pending: false,
    revenue: money,
    ...over,
  }) as S['AttributionRow'];

/** Marina only. One row with every level, one with a campaign only, one with no ids (organic or untagged). */
export const ATTRIBUTION: S['AttributionReport'] = {
  data_as_of: AS_OF,
  data: [
    attributionRow({ period: '2030-02-01', activity: steps(4, 2, 1), cohort: steps(4, 3, 2) }),
    attributionRow(),
    attributionRow({ campaign_id: CAMPAIGN_B, adset_id: null, ad_id: null, activity: steps(3, 1, 0), cohort: steps(3, 2, 0), pending: true }),
    attributionRow({ campaign_id: null, adset_id: null, ad_id: null, activity: steps(9, 5, 4), cohort: steps(8, 4, 3) }),
  ],
};

/** a workflow id: its end tells it from another (the start is a clock value) */
export const LOST_WORKFLOW = id('deal', 5);

export const lostRow = (over: Partial<S['LostReasonRow']> = {}): S['LostReasonRow'] =>
  ({
    period: '2030-03-01',
    location_id: MARINA.id,
    reason_key: 'too_expensive',
    workflow: null,
    lost: 4,
    pending: false,
    revenue: money,
    ...over,
  }) as S['LostReasonRow'];

export const LOST: S['LostReasonsReport'] = {
  data_as_of: AS_OF,
  data: [
    lostRow({ period: '2030-02-01', reason_key: 'no_answer', lost: 7 }),
    lostRow(),
    lostRow({ reason_key: 'chose_other_clinic', lost: 2, pending: true }),
    lostRow({ reason_key: null, workflow: { id: LOST_WORKFLOW, version: 3 }, lost: 5 }),
  ],
};

/** The clinic's labels for two of the codes; `chose_other_clinic` is not listed, so its code shows as it is. */
export const LOST_REASONS = [
  { id: id('stage', 71), key: 'too_expensive', label: 'Test price too high', retired_at: null, version: 1 },
  { id: id('stage', 72), key: 'no_answer', label: 'Test no answer', retired_at: '2030-01-01T00:00:00Z', version: 2 },
];

export const originRow = (over: Partial<S['ActivityByOriginRow']> = {}): S['ActivityByOriginRow'] =>
  ({
    period: '2030-03-01',
    location_id: MARINA.id,
    origin: 'user',
    stage_changes: 30,
    referrer_changes: 4,
    tasks_created: 12,
    pending: false,
    revenue: money,
    ...over,
  }) as S['ActivityByOriginRow'];

export const ORIGINS: S['ActivityByOriginReport'] = {
  data_as_of: AS_OF,
  data: [
    originRow({ period: '2030-02-01', stage_changes: 21, referrer_changes: 1, tasks_created: 8 }),
    originRow(),
    originRow({ origin: 'automation', stage_changes: 11, referrer_changes: 0, tasks_created: 6, pending: true }),
    originRow({ origin: 'import', stage_changes: 50, referrer_changes: 2, tasks_created: 0 }),
    originRow({ origin: 'zz_new_origin', stage_changes: 1, referrer_changes: 1, tasks_created: 1 }),
    originRow({ origin: 'zz_other_origin', stage_changes: 2, referrer_changes: 0, tasks_created: 3 }),
  ],
};

export async function mockReports(page: Page, over: Record<string, Answer> = {}): Promise<void> {
  await mockApi(page, {
    '/v1/locations': page1([MARINA, DEIRA]),
    '/v1/reports/funnel': json(FUNNEL),
    '/v1/reports/funnel-by-source': json(BY_SOURCE),
    '/v1/reports/funnel/cells': cellPages,
    '/v1/reports/outcomes': json(OUTCOMES),
    '/v1/reports/referrals': json(referralReport()),
    '/v1/reports/queues': json(QUEUES),
    '/v1/reports/workflows': json(WORKFLOWS),
    '/v1/inquiry-lost-reasons': list(LOST_REASONS),
    '/v1/reports/attribution': json(ATTRIBUTION),
    '/v1/reports/lost-reasons': json(LOST),
    '/v1/reports/activity-by-origin': json(ORIGINS),
    // no grouping field yet: the campaign section says so (the campaign spec gives its own answers)
    '/v1/reports/campaigns/groups': json({ data: [] }),
    ...over,
  });
}
