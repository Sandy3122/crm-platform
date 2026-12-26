// The business calls of the console (M17-06, M17-07); shapes as api/ops-openapi.yaml says (apps/ops never imports the
// server's code, so they are written out here). The first admin's address goes to the server in a request body only.
import { ops } from '@ops/api/ops';
import {
  type BusinessFilters,
  type BusinessState,
  filtersToParams,
  PAGE_SIZE,
} from '@ops/lib/business-filters';

export interface BusinessRow {
  readable: true;
  id: string;
  name: string;
  countryCode: string;
  state: BusinessState;
  mode: 'normal' | 'maintenance';
  kind: 'standard' | 'sandbox';
  planCode: string;
  staffSeatsUsed: number;
  locationsUsed: number;
  bundleEndsOn: string | null;
  decisionDue: boolean;
  createdAt: string;
}

export interface BusinessFacts extends BusinessRow {
  staffSeatLimit: number;
  locationLimit: number;
  stateChangedAt: string;
  suspendedAt: string | null;
  decisionDueOn: string | null;
  maintenanceSince: string | null;
  bundle: {
    startsOn: string;
    endsOn: string;
    termMonths: number;
    paymentState: 'recorded_paid' | 'recorded_unpaid';
  } | null;
  decisionDueReasons: ('bundle_ended' | 'suspension_due')[];
}

export interface BusinessAction {
  at: string;
  action: string;
  result: 'attempted' | 'done' | 'refused' | 'failed' | 'preview';
  resultCode: string | null;
  operatorId: string;
  operatorRole: 'owner' | 'support' | 'billing';
  reasonCode: string | null;
  ticket: string | null;
}

/** A business whose facts could not be read just now (the list still answers). */
export interface UnreadableRow {
  readable: false;
  id: string;
  state: BusinessState;
  mode: 'normal' | 'maintenance';
}

export interface BusinessPage {
  items: (BusinessRow | UnreadableRow)[];
  /** null when a search inside each business stopped early (the page is full and there is more) */
  total: number | null;
  more: boolean;
  page: number;
  pageSize: number;
}

export interface BusinessOptions {
  countries: { code: string; timeZone: string; currency: string }[];
  plans: string[];
  startingPlan: string;
}

export interface Why {
  reason: string;
  ticket: string;
}

export interface NewBusinessInput extends Why {
  name: string;
  countryCode: string;
  timeZone: string;
  currency: string;
  planCode?: string;
  locationName?: string;
  adminEmail: string;
}

export interface NewTestBusinessInput extends Why {
  partner: string;
  number: number;
  countryCode: 'AE' | 'IN';
  adminEmail: string;
}

export const businesses = {
  /** Codes go in the address; search text only ever in a POST body (never in a URL, PADR-102 point 8). */
  list: (f: BusinessFilters, q: string) => {
    const text = q.trim();
    if (text)
      return ops.post<BusinessPage>('/businesses/search', {
        q: text,
        ...(f.state ? { state: f.state } : {}),
        ...(f.plan ? { plan: f.plan } : {}),
        ...(f.country ? { country: f.country } : {}),
        ...(f.decisionDue !== null ? { decisionDue: f.decisionDue } : {}),
        page: f.page,
        pageSize: PAGE_SIZE,
      });
    const p = filtersToParams(f);
    p.set('pageSize', String(PAGE_SIZE));
    return ops.get<BusinessPage>(`/businesses?${p.toString()}`);
  },
  options: () => ops.get<BusinessOptions>('/businesses/options'),
  get: (id: string) =>
    ops.get<{ business: BusinessFacts; recentActions: BusinessAction[] }>(
      `/businesses/${encodeURIComponent(id)}`,
    ),
  create: (input: NewBusinessInput) => ops.post<{ businessId: string }>('/businesses', input),
  createTest: (input: NewTestBusinessInput) =>
    ops.post<{ businessId: string; made: boolean }>('/businesses/test', input),
  resendInvite: (id: string, why: Why) =>
    ops.post<Record<string, never>>(`/businesses/${encodeURIComponent(id)}/invite`, why),
};
