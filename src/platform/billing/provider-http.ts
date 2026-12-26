// The one way the payment adapters call out (PADR-097 amendment 1 point 1, M17-12): plain HTTPS to the provider's fixed API
// host, no SDK. The same shape as the Gallabox client (src/platform/messaging/gallabox.ts): an injected fetch (tests pass a
// mock; nothing reaches the network), ONE deadline for the whole exchange, redirects refused (they could carry the key
// header elsewhere), the answer read up to a cap. A failure is a code; never the key, the body or the provider's text.
import { timingSafeEqual } from 'node:crypto';

export const PAYMENT_PROVIDERS = ['razorpay', 'stripe'] as const;
export type PaymentProviderName = (typeof PAYMENT_PROVIDERS)[number];
export const isPaymentProvider = (v: unknown): v is PaymentProviderName =>
  typeof v === 'string' && (PAYMENT_PROVIDERS as readonly string[]).includes(v);

/**
 * `unavailable`: nothing happened (timeout before an answer on a read, 429, 5xx): safe to retry. `outcome_unknown`: a write
 * whose answer never came; retried only where the call is idempotent. `auth_failed`, `rejected`, `not_found`, `bad_answer`: a
 * retry gives the same answer.
 */
export type ProviderCallCode =
  | 'auth_failed'
  | 'rejected'
  | 'not_found'
  | 'unavailable'
  | 'outcome_unknown'
  | 'bad_answer';

export class ProviderCallError extends Error {
  readonly code: ProviderCallCode;
  constructor(code: ProviderCallCode) {
    super(`payment provider call: ${code}`);
    this.name = 'ProviderCallError';
    this.code = code;
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_ANSWER_BYTES = 1_048_576;

export interface ProviderHttpOptions {
  readonly baseUrl: string;
  readonly fetch?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
}

/** The base must be https (or plain http to this machine, for a local stub only). */
export function checkedBase(base: string, provider: string): string {
  const b = base.replace(/\/+$/, '');
  if (!/^https:\/\/[^/]+$/.test(b) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(b))
    throw new Error(`${provider}: the base address must be https`);
  return b;
}

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A provider id we keep: letters, digits and underscore (the tables check the same). */
export const providerId = (v: unknown): string | undefined =>
  typeof v === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(v) ? v : undefined;
export const minorAmount = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
export const currencyCode = (v: unknown): string | undefined =>
  typeof v === 'string' && /^[A-Za-z]{3}$/.test(v) ? v.toUpperCase() : undefined;
export const httpsUrl = (v: unknown): string | undefined =>
  typeof v === 'string' && /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9_./?=&%-]{0,500}$/.test(v) ? v : undefined;

/** Constant-time comparison of two hex strings of the same length; anything else is false. */
export function hexEqual(a: string, b: string): boolean {
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b) || a.length !== b.length || a.length % 2)
    return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/**
 * One call. `isWrite`: an answer that never came is `outcome_unknown` (the provider may have acted), not `unavailable`.
 * Returns the parsed JSON object of a 2xx answer.
 */
export async function providerCall(
  o: ProviderHttpOptions,
  req: { method: string; path: string; headers: Record<string, string>; body?: string; isWrite: boolean },
): Promise<Obj> {
  const doFetch = o.fetch ?? fetch;
  const unclear = () => new ProviderCallError(req.isWrite ? 'outcome_unknown' : 'unavailable');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    let res: Response;
    try {
      res = await doFetch(`${o.baseUrl}${req.path}`, {
        method: req.method,
        headers: { accept: 'application/json', ...req.headers },
        ...(req.body === undefined ? {} : { body: req.body }),
        signal: ctl.signal,
        redirect: 'error',
      });
    } catch {
      throw unclear();
    }
    const status = res.status;
    let text: string;
    try {
      text = await res.text();
    } catch {
      throw unclear();
    }
    if (status === 401 || status === 403) throw new ProviderCallError('auth_failed');
    if (status === 404) throw new ProviderCallError('not_found');
    if (status === 429 || status >= 500)
      throw new ProviderCallError(req.isWrite ? 'outcome_unknown' : 'unavailable');
    if (status >= 400) throw new ProviderCallError('rejected');
    if (status < 200 || status >= 300) throw new ProviderCallError('bad_answer');
    if (text.length > MAX_ANSWER_BYTES) throw new ProviderCallError('bad_answer');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ProviderCallError('bad_answer');
    }
    if (!isObj(parsed)) throw new ProviderCallError('bad_answer');
    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

/** What an adapter does at the provider (src/platform/billing/online-work.ts calls these from the work queue). */
export interface OnlineProviderClient {
  readonly name: PaymentProviderName;
  /** A hosted page for one bundle. `ourId` is OUR payment_link row id: the provider keeps it as a reference. */
  createLink(input: {
    ourId: string;
    amountMinor: number;
    currency: string;
    description: string;
  }): Promise<{ linkId: string; url: string }>;
  /**
   * The provider's page where the business agrees to automatic renewal (Stripe: a payment link with a recurring price, the
   * subscription id arrives with the first callback; Razorpay: a subscription and its own page).
   */
  createSubscription(input: {
    ourId: string;
    termMonths: number;
    amountMinor: number;
    currency: string;
    description: string;
  }): Promise<{ url: string; linkId?: string; subscriptionId?: string }>;
  /** Stops the subscription now: no further charge. */
  cancelSubscription(subscriptionId: string): Promise<void>;
  /** A link nobody used any more (Stripe only; Razorpay answers without a call). */
  deactivateLink(linkId: string): Promise<void>;
}

/**
 * A provider callback in our words (src/platform/billing/online.ts). Only ids, an amount and a currency: never a name, an
 * address, a card field or the payload.
 */
export interface ProviderEvent {
  provider: PaymentProviderName;
  eventId: string;
  /** the provider's event type, e.g. `payment_link.paid`, `invoice.paid` */
  type: string;
  kind:
    | 'link_paid'
    | 'charge_paid'
    | 'charge_failed'
    | 'subscription_bound'
    | 'subscription_active'
    | 'subscription_ended';
  /** the provider's payment link id (link_paid, subscription_bound) */
  linkId?: string | undefined;
  /** the provider's subscription id */
  subscriptionId?: string | undefined;
  /** the provider's payment (or invoice) id: one payment is recorded once */
  paymentId?: string | undefined;
  amountMinor?: number | undefined;
  currency?: string | undefined;
  /**
   * The id of OUR subscription row that we put in the provider's metadata. Never used to find a business: only to answer
   * "not yet" (503) when a charge arrives before the event that tells us the subscription's id.
   */
  ourSubscriptionHint?: string | undefined;
  /**
   * The id of OUR link row that we put in the provider's notes or metadata. Never used to find a business or record money:
   * only to put an unmatched payment on the decision-due list of the business that row belongs to.
   */
  ourLinkHint?: string | undefined;
  /** Stripe's `livemode`: compared with the mode the keys were entered in (absent for Razorpay: one secret per mode) */
  live?: boolean | undefined;
  /** when the provider created the event (Unix seconds), when it says so: bounds how long "not yet" may be answered */
  createdAt?: number | undefined;
}
