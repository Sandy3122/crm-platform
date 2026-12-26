// The Razorpay adapter (PADR-097 amendment 1, M17-12/13): payment links, subscriptions (card or UPI AutoPay mandate, chosen by
// the business on Razorpay's own page) and the callback check. Plain HTTPS to the fixed host with HTTP basic auth (key id and
// key secret); JSON bodies. Read on 2026-12-26 (test mode shapes; not tried against Razorpay):
//   payment links  https://razorpay.com/docs/api/payments/payment-links/create-standard/ (amount in paise, reference_id
//                  unique per account, `short_url`); fetch by reference_id: GET /v1/payment_links?reference_id=...
//   subscriptions  https://razorpay.com/docs/api/payments/subscriptions/ (POST /v1/plans {period, interval, item}, POST
//                  /v1/subscriptions {plan_id, total_count}, `short_url`; POST /v1/subscriptions/:id/cancel)
//   webhooks       https://razorpay.com/docs/webhooks/validate-test/ (X-Razorpay-Signature = hex HMAC-SHA256 of the raw body
//                  with the webhook secret; x-razorpay-event-id names the event; duplicates are possible)
//   events         payment_link.paid, subscription.authenticated/activated/charged/pending/halted/cancelled/completed
import { createHmac } from 'node:crypto';
import {
  checkedBase,
  currencyCode,
  hexEqual,
  httpsUrl,
  isObj,
  minorAmount,
  type Obj,
  type OnlineProviderClient,
  ProviderCallError,
  type ProviderEvent,
  providerCall,
  providerId,
} from './provider-http.ts';

export const RAZORPAY_BASE_URL = 'https://api.razorpay.com';

export interface RazorpayKeys {
  readonly keyId: string;
  readonly keySecret: string;
}

/** A subscription renews for ten years at most; the business or an owner stops it any time. */
const RENEWAL_YEARS = 10;

export function createRazorpayClient(opts: {
  credentials: () => Promise<RazorpayKeys>;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): OnlineProviderClient {
  const http = {
    baseUrl: checkedBase(opts.baseUrl ?? RAZORPAY_BASE_URL, 'razorpay'),
    fetch: opts.fetch,
    timeoutMs: opts.timeoutMs,
  };
  async function call(method: string, path: string, body: unknown, isWrite: boolean): Promise<Obj> {
    let keys: RazorpayKeys;
    try {
      keys = await opts.credentials();
    } catch {
      throw new ProviderCallError('auth_failed');
    }
    const auth = Buffer.from(`${keys.keyId}:${keys.keySecret}`, 'utf8').toString('base64');
    return providerCall(http, {
      method,
      path,
      headers: {
        authorization: `Basic ${auth}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      isWrite,
    });
  }
  const linkOf = (o: Obj): { linkId: string; url: string } => {
    const linkId = providerId(o.id);
    const url = httpsUrl(o.short_url);
    if (!linkId || !url) throw new ProviderCallError('bad_answer');
    return { linkId, url };
  };

  return {
    name: 'razorpay',
    async createLink({ ourId, amountMinor, currency, description }) {
      // a retry after an answer that never came: the link made then is found by our reference, never made twice
      const found = await call(
        'GET',
        `/v1/payment_links?reference_id=${encodeURIComponent(ourId)}`,
        undefined,
        false,
      );
      const items = Array.isArray(found.payment_links) ? found.payment_links : [];
      const first = items.find((x) => isObj(x) && x.reference_id === ourId);
      if (isObj(first)) return linkOf(first);
      return linkOf(
        await call(
          'POST',
          '/v1/payment_links',
          {
            amount: amountMinor,
            currency,
            accept_partial: false,
            reference_id: ourId,
            description,
            // the business gets the link from us (the CRM's billing page, our e-mail), not from Razorpay
            notify: { sms: false, email: false },
            reminder_enable: false,
            notes: { crm_link: ourId },
          },
          true,
        ),
      );
    },
    async createSubscription({ ourId, termMonths, amountMinor, currency, description }) {
      const plan = await call(
        'POST',
        '/v1/plans',
        {
          period: 'monthly',
          interval: termMonths,
          item: { name: description, amount: amountMinor, currency },
          notes: { crm_subscription: ourId },
        },
        true,
      );
      const planId = providerId(plan.id);
      if (!planId) throw new ProviderCallError('bad_answer');
      const sub = await call(
        'POST',
        '/v1/subscriptions',
        {
          plan_id: planId,
          total_count: Math.floor((RENEWAL_YEARS * 12) / termMonths),
          quantity: 1,
          customer_notify: 1,
          notes: { crm_subscription: ourId },
        },
        true,
      );
      const subscriptionId = providerId(sub.id);
      const url = httpsUrl(sub.short_url);
      if (!subscriptionId || !url) throw new ProviderCallError('bad_answer');
      return { subscriptionId, url };
    },
    async cancelSubscription(subscriptionId) {
      if (!providerId(subscriptionId)) throw new ProviderCallError('rejected');
      await call('POST', `/v1/subscriptions/${subscriptionId}/cancel`, { cancel_at_cycle_end: 0 }, true);
    },
    async deactivateLink() {
      // a Razorpay subscription has its own page; nothing to switch off
    },
  };
}

/** The callback check: hex HMAC-SHA256 of the exact raw body with the webhook secret, compared in constant time. */
export function verifyRazorpaySignature(raw: Buffer, header: unknown, hookSecret: string): boolean {
  if (typeof header !== 'string' || header.length !== 64 || hookSecret.length === 0) return false;
  const expected = createHmac('sha256', hookSecret).update(raw).digest('hex');
  return hexEqual(expected, header.toLowerCase());
}

const entityOf = (payload: Obj, key: string): Obj | undefined => {
  const box = payload[key];
  return isObj(box) && isObj(box.entity) ? box.entity : undefined;
};

/**
 * A verified callback in our words, or null for an event we do not act on. `eventIdHeader` is x-razorpay-event-id (the body
 * carries no event id). Only ids, the amount and the currency are read.
 */
export function parseRazorpayEvent(body: unknown, eventIdHeader: unknown): ProviderEvent | null {
  const eventId = providerId(eventIdHeader);
  if (!eventId || !isObj(body) || typeof body.event !== 'string' || !isObj(body.payload)) return null;
  const type = body.event;
  if (!/^[a-z][a-z_.]{1,63}$/.test(type)) return null;
  const payload = body.payload;
  const payment = entityOf(payload, 'payment');
  const base = { provider: 'razorpay' as const, eventId, type };
  if (type === 'payment_link.paid') {
    const link = entityOf(payload, 'payment_link');
    const linkId = providerId(link?.id);
    const paymentId = providerId(payment?.id);
    const amountMinor = minorAmount(payment?.amount);
    const currency = currencyCode(payment?.currency);
    if (!linkId || !paymentId || amountMinor === undefined || !currency) return null;
    const notes = isObj(link?.notes) ? link.notes : undefined;
    const ourLinkHint = typeof notes?.crm_link === 'string' ? notes.crm_link : undefined;
    return { ...base, kind: 'link_paid', linkId, paymentId, amountMinor, currency, ourLinkHint };
  }
  const subscriptionId = providerId(entityOf(payload, 'subscription')?.id);
  if (!subscriptionId) return null;
  switch (type) {
    case 'subscription.charged': {
      const paymentId = providerId(payment?.id);
      const amountMinor = minorAmount(payment?.amount);
      const currency = currencyCode(payment?.currency);
      if (!paymentId || amountMinor === undefined || !currency) return null;
      return { ...base, kind: 'charge_paid', subscriptionId, paymentId, amountMinor, currency };
    }
    // a charge failed and Razorpay retries (pending) or has given up (halted)
    case 'subscription.pending':
    case 'subscription.halted':
      return { ...base, kind: 'charge_failed', subscriptionId };
    case 'subscription.authenticated':
    case 'subscription.activated':
      return { ...base, kind: 'subscription_active', subscriptionId };
    case 'subscription.cancelled':
    case 'subscription.completed':
      return { ...base, kind: 'subscription_ended', subscriptionId };
    default:
      return null;
  }
}
