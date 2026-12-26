// Platform billing (PADR-097, PADR-066; M11-06): ONE payment-provider port and, at launch, ONE manual adapter. M17-12/13
// (PADR-097 amendment 1) add the Razorpay and Stripe adapters (online.ts, online-work.ts), off until an owner switches them on;
// they record through the same functions as the manual adapter. The
// operator records a bundle purchase (the CRM issues its own invoice record in the same transaction) and, when it was
// recorded unpaid, its payment later (bank transfer, or an invoice paid outside the CRM; no new invoice). Online providers per market are later adapters of this port
// (Q-052). No card data enters the CRM by any path. Prices are the owner's data: the amount is what the operator records.
//
// The port's four operations (PADR-097 point 1): record a purchase, record a payment, issue an invoice record (the
// manual adapter issues it inside the purchase, so it is part of `recordPurchase`), read the state.
import type { Clock } from '../clock/index.ts';
import type { Database } from '../db/index.ts';
import {
  type RecordBundleInput,
  type RecordBundleResult,
  type RecordPaymentInput,
  recordBundle,
  recordBundlePayment,
} from './admin.ts';
import { type BillingAnswer, readBilling } from './read.ts';

export {
  addMonths,
  BUNDLE_RECORDED,
  BUNDLE_TERMS,
  type BundleTerm,
  PAYMENT_RECORDED,
  type RecordBundleInput,
  type RecordBundleRefusal,
  RecordBundleRefused,
  type RecordBundleResult,
  type RecordPaymentInput,
  recordBundle,
  recordBundlePayment,
} from './admin.ts';
export {
  type AcceptAnswer,
  type AutoRenewalView,
  acceptProviderEvent,
  autoRenewalOf,
  clearPaymentAttention,
  defaultProviderFor,
  NOT_YET_WINDOW_MS,
  type OnlineBillingView,
  type OnlinePaymentRefusal,
  OnlinePaymentRefused,
  onlineBillingIn,
  openPaymentAttention,
  PAYMENT_FAILED_MAIL_KIND,
  type PaymentAttentionView,
  type PaymentLinkView,
  PROVIDER_CALL_KIND,
  PROVIDER_EVENT_KIND,
  type ProviderSetting,
  paymentLinksOf,
  providerForBusiness,
  providerSettings,
  requestPaymentLink,
  requestPaymentLinkIn,
  setBusinessProvider,
  setProviderEnabled,
  startAutoRenewal,
  startAutoRenewalIn,
  stopAutoRenewal,
  stopAutoRenewalIn,
} from './online.ts';
export {
  CHARGE_FAILED,
  endAutoRenewalNow,
  ONLINE_PAYMENT_RECORDED,
  type OnlineDeps,
  onlinePaymentKinds,
  PAYMENT_SUBSCRIPTIONS,
} from './online-work.ts';
export {
  isPaymentProvider,
  PAYMENT_PROVIDERS,
  type PaymentProviderName,
  ProviderCallError,
  type ProviderEvent,
} from './provider-http.ts';
export {
  forgetProviderHookSecrets,
  type ProviderKeysRefusal,
  ProviderKeysRefused,
  type ProviderMode,
  providerHookSecret,
  providerKeysStored,
  storeProviderKeys,
} from './provider-keys.ts';
export {
  parseRazorpayEvent,
  RAZORPAY_BASE_URL,
  type RazorpayKeys,
  verifyRazorpaySignature,
} from './razorpay.ts';
export { type BillingAnswer, dayOf, daysBetween, readBilling } from './read.ts';
export {
  armBillingRenewalSweep,
  BILLING_RENEWAL_DUE,
  BILLING_RENEWAL_MAIL_KIND,
  BILLING_RENEWAL_SWEEP_KIND,
  BILLING_VIEW,
  type BillingDeps,
  billingKinds,
  type DecisionDue,
  decisionDueIn,
  decisionDueOf,
  ensureBillingRenewalSweep,
  listDecisionDue,
  RENEWAL_OFFSETS_DAYS,
} from './renewal.ts';
export {
  parseStripeEvent,
  STRIPE_BASE_URL,
  STRIPE_TOLERANCE_SECONDS,
  type StripeKeys,
  verifyStripeSignature,
} from './stripe.ts';

/** The payment-provider port. */
export interface PaymentProvider {
  readonly name: string;
  /** a bundle purchase and its invoice record, one transaction, one audit row */
  recordPurchase(input: RecordBundleInput): Promise<RecordBundleResult>;
  /** the payment of a bundle recorded unpaid: a payment row and one audit row; the invoice is not re-issued */
  recordPayment(input: RecordPaymentInput): Promise<{ applied: boolean; bundleId: string }>;
  /** the tenant's bundle, days left and invoices, read as the tenant */
  state(tenantId: string, clock: Clock): Promise<BillingAnswer>;
}

/** The launch adapter: everything is recorded by the operator (tools/ops/record-bundle.ts). */
export function manualPaymentProvider(db: Database): PaymentProvider {
  return {
    name: 'manual',
    recordPurchase: (input) => recordBundle(db, input),
    recordPayment: (input) => recordBundlePayment(db, input),
    state: (tenantId, clock) => db.withTenant(tenantId, (tx) => readBilling(tx, clock.now())),
  };
}
