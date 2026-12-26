// The money calls of the console (M17-11 to M17-13); shapes as api/ops-openapi.yaml (tag Money) says. apps/ops never imports
// the server's code, so they are written out here. A key goes to the server in a request body only and never comes back.
import { ops } from '@ops/api/ops';

export type ProviderName = 'razorpay' | 'stripe';
export type PaymentState = 'recorded_paid' | 'recorded_unpaid' | 'void';

export interface PanelBundle {
  id: string;
  termMonths: 3 | 6 | 12;
  startsOn: string;
  endsOn: string;
  paymentState: PaymentState;
  replacedBy: string | null;
  replaces: string | null;
  recordedAt: string;
  invoice: { number: number; amountMinor: number; currency: string; state: 'issued' | 'void' } | null;
}

export interface PaymentLink {
  id: string;
  bundleId: string;
  provider: ProviderName;
  state: 'requested' | 'open' | 'paid' | 'mismatch' | 'failed' | 'cancelled';
  url: string | null;
  amountMinor: number;
  currency: string;
  failureCode: string | null;
  createdAt: string;
  paidAt: string | null;
}

export type RenewalState =
  | 'requested'
  | 'awaiting_customer'
  | 'active'
  | 'past_due'
  | 'cancel_requested'
  | 'cancelled'
  | 'failed';

export interface AutoRenewal {
  id: string;
  provider: ProviderName;
  state: RenewalState;
  termMonths: number;
  amountMinor: number;
  currency: string;
  url: string | null;
  failureCode: string | null;
  lastChargedAt: string | null;
  cancelledAt: string | null;
}

export interface PaymentIssue {
  id: string;
  businessId: string;
  businessName?: string | null;
  reason: string;
  provider: ProviderName;
  createdAt: string;
}

export interface BusinessBilling {
  businessId: string;
  state: string;
  currency: string | null;
  bundles: PanelBundle[];
  links: PaymentLink[];
  renewal: AutoRenewal | null;
  attention: PaymentIssue[];
  provider: { name: ProviderName; chosen: boolean; enabled: boolean } | null;
}

export interface RecordBundleResult {
  applied: boolean;
  termMonths: number;
  startsOn: string;
  endsOn: string;
  paymentState: 'recorded_paid' | 'recorded_unpaid';
  bundleId?: string;
  invoiceNumber?: number;
}

export interface InvoiceRow {
  businessId: string;
  businessName: string;
  number: number;
  periodStart: string;
  periodEnd: string;
  amountMinor: number;
  currency: string;
  state: 'issued' | 'void';
  issuedAt: string;
  paid: boolean;
}

export interface InvoicePage {
  items: InvoiceRow[];
  total: number;
  unreadable: number;
  complete: boolean;
  page: number;
  pageSize: number;
}

export interface ProviderSetting {
  provider: ProviderName;
  enabled: boolean;
  mode: 'test' | 'live';
  keysEntered: boolean;
  changedAt: string | null;
}

/** Every money action takes a reason code; the ticket is optional. */
export interface Why {
  reason: string;
  ticket?: string;
}

export interface BundleInput extends Why {
  termMonths: number;
  startsOn: string;
  amountMinor: number;
  currency: string;
  paid: boolean;
  replacesBundleId?: string;
  confirm: boolean;
}

export interface KeysInput extends Why {
  mode: 'test' | 'live';
  keyId?: string;
  keySecret?: string;
  secretKey?: string;
  hookSecret: string;
}

const of = (id: string) => `/businesses/${encodeURIComponent(id)}/billing`;

export const money = {
  billing: (businessId: string) => ops.get<BusinessBilling>(of(businessId)),
  recordBundle: (businessId: string, input: BundleInput) =>
    ops.post<RecordBundleResult>(`${of(businessId)}/bundles`, input),
  recordPayment: (businessId: string, input: Why & { bundleId: string; confirm: boolean }) =>
    ops.post<{ applied: boolean; bundleId: string }>(`${of(businessId)}/payments`, input),
  setProvider: (businessId: string, input: Why & { provider: ProviderName }) =>
    ops.post<{ provider: ProviderName }>(`${of(businessId)}/provider`, input),
  sendLink: (businessId: string, input: Why & { bundleId: string }) =>
    ops.post<{ linkId: string; provider: ProviderName; state: 'requested' }>(
      `${of(businessId)}/links`,
      input,
    ),
  startRenewal: (
    businessId: string,
    input: Why & { termMonths: number; amountMinor: number; currency: string },
  ) => ops.post<{ subscriptionId: string; state: 'requested' }>(`${of(businessId)}/renewal`, input),
  stopRenewal: (businessId: string, input: Why) =>
    ops.post<{ subscriptionId: string; state: 'cancel_requested' }>(`${of(businessId)}/renewal/stop`, input),
  invoices: (page: number, pageSize: number) =>
    ops.get<InvoicePage>(`/billing/invoices?page=${page}&pageSize=${pageSize}`),
  issues: () => ops.get<{ items: PaymentIssue[] }>('/billing/attention'),
  clearIssue: (id: string, why: Why) =>
    ops.post<undefined>(`/billing/attention/${encodeURIComponent(id)}/clear`, why),
  providers: () => ops.get<{ providers: ProviderSetting[]; production: boolean }>('/platform/payments'),
  storeKeys: (provider: ProviderName, input: KeysInput) =>
    ops.post<ProviderSetting>(`/platform/payments/${provider}/keys`, input),
  setEnabled: (provider: ProviderName, input: Why & { enabled: boolean }) =>
    ops.post<ProviderSetting & { changed: boolean }>(`/platform/payments/${provider}/enabled`, input),
};
