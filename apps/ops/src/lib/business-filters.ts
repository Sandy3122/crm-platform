// The business list's filters as they live in the address bar (M17-06): state, plan, country, decision-due, the search
// text and the page. Ids and codes only, never a business name: the search text is the one exception, and it is whatever
// the operator typed (a part of a name or an id), kept in the address so Back and a reload show the same list. Kept free of
// words and React so it can be tested on its own.
import type { OpsRole } from '@ops/nav/menu';

export const BUSINESS_STATES = ['provisioning', 'active', 'suspended', 'offboarding', 'deleted'] as const;
export type BusinessState = (typeof BUSINESS_STATES)[number];
export const PAGE_SIZE = 25;

export interface BusinessFilters {
  state: BusinessState | null;
  plan: string | null;
  country: string | null;
  decisionDue: boolean | null;
  q: string;
  page: number;
}

export const NO_FILTERS: BusinessFilters = {
  state: null,
  plan: null,
  country: null,
  decisionDue: null,
  q: '',
  page: 1,
};

const PLAN = /^[a-z0-9_]{1,32}$/;
const COUNTRY = /^[A-Z]{2}$/;

/** Reads the filters from the address; anything malformed is dropped (the list then shows everything). */
export function parseFilters(params: URLSearchParams): BusinessFilters {
  const state = params.get('state');
  const plan = params.get('plan');
  const country = params.get('country');
  const due = params.get('decisionDue');
  const page = Number(params.get('page') ?? '1');
  return {
    state: state && (BUSINESS_STATES as readonly string[]).includes(state) ? (state as BusinessState) : null,
    plan: plan && PLAN.test(plan) ? plan : null,
    country: country && COUNTRY.test(country) ? country : null,
    decisionDue: due === 'true' ? true : due === 'false' ? false : null,
    q: (params.get('q') ?? '').slice(0, 200),
    page: Number.isInteger(page) && page >= 1 && page <= 10_000 ? page : 1,
  };
}

/** The address's (and the API's) query for the filters; empty values and page 1 are left out. */
export function filtersToParams(f: BusinessFilters): URLSearchParams {
  const p = new URLSearchParams();
  if (f.state) p.set('state', f.state);
  if (f.plan) p.set('plan', f.plan);
  if (f.country) p.set('country', f.country);
  if (f.decisionDue !== null) p.set('decisionDue', String(f.decisionDue));
  const q = f.q.trim();
  if (q) p.set('q', q);
  if (f.page > 1) p.set('page', String(f.page));
  return p;
}

/** A change of any filter starts again at page 1; only the pager moves pages. */
export function withFilter(
  f: BusinessFilters,
  change: Partial<Omit<BusinessFilters, 'page'>>,
): BusinessFilters {
  return { ...f, ...change, page: 1 };
}

export const hasFilters = (f: BusinessFilters): boolean =>
  f.state !== null || f.plan !== null || f.country !== null || f.decisionDue !== null || f.q.trim() !== '';

export const pageCount = (total: number, pageSize = PAGE_SIZE): number =>
  Math.max(1, Math.ceil(total / pageSize));

/** What a role may start from the business screens (the server's permission point stays the judge). */
export function businessActionsFor(role: OpsRole | undefined): {
  create: boolean;
  createTest: boolean;
  resendInvite: boolean;
  choosePlan: boolean;
} {
  const helps = role === 'owner' || role === 'support';
  return { create: helps, createTest: helps, resendInvite: helps, choosePlan: role === 'owner' };
}

/** The badge tone of a business state. */
export function stateTone(state: BusinessState): 'success' | 'warning' | 'danger' | 'secondary' {
  switch (state) {
    case 'active':
      return 'success';
    case 'suspended':
      return 'warning';
    case 'offboarding':
    case 'deleted':
      return 'danger';
    default:
      return 'secondary';
  }
}
