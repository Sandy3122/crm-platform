// The Stripe adapter (PADR-097 amendment 1, M17-12/13): payment links (one-time, and recurring for automatic renewal) and the
// callback check. Plain HTTPS to the fixed host, `Authorization: Bearer` with the secret key, form-encoded bodies, an
// Idempotency-Key on every write (built from OUR row id, so a retry never makes a second price or link). Read on 2026-12-26
// (test mode shapes; not tried against Stripe):
//   prices         https://docs.stripe.com/api/prices/create (unit_amount, currency, product_data[name], recurring[interval],
//                  recurring[interval_count] up to 12 months)
//   payment links  https://docs.stripe.com/api/payment_links/payment_links/create (line_items[0][price] is required: a price
//                  first; metadata; restrictions[completed_sessions][limit]; subscription_data[metadata]; `url`)
//   subscriptions  https://docs.stripe.com/api/subscriptions/cancel (DELETE /v1/subscriptions/:id ends it now)
//   webhooks       https://docs.stripe.com/webhooks (Stripe-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.raw body"> with the
//                  endpoint secret; 5-minute default tolerance; duplicates are possible: the event `id` is unique)
//   events         checkout.session.completed / async_payment_succeeded (payment_link, mode, subscription), invoice.paid,
//                  invoice.payment_failed (the subscription at `parent.subscription_details.subscription` from API version
//                  2025-03-31, at `subscription` before), customer.subscription.deleted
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

export const STRIPE_BASE_URL = 'https://api.stripe.com';
/** Stripe's documented default tolerance for a callback's timestamp */
export const STRIPE_TOLERANCE_SECONDS = 300;

export interface StripeKeys {
  readonly secretKey: string;
}

const form = (fields: Record<string, string | number>): string =>
  Object.entries(fields)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');

export function createStripeClient(opts: {
  credentials: () => Promise<StripeKeys>;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): OnlineProviderClient {
  const http = {
    baseUrl: checkedBase(opts.baseUrl ?? STRIPE_BASE_URL, 'stripe'),
    fetch: opts.fetch,
    timeoutMs: opts.timeoutMs,
  };
  async function call(
    method: string,
    path: string,
    fields: Record<string, string | number> | undefined,
    idempotencyKey: string | undefined,
  ): Promise<Obj> {
    let keys: StripeKeys;
    try {
      keys = await opts.credentials();
    } catch {
      throw new ProviderCallError('auth_failed');
    }
    return providerCall(http, {
      method,
      path,
      headers: {
        authorization: `Bearer ${keys.secretKey}`,
        ...(fields === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      },
      ...(fields === undefined ? {} : { body: form(fields) }),
      isWrite: method !== 'GET',
    });
  }
  async function price(fields: Record<string, string | number>, key: string): Promise<string> {
    const p = await call('POST', '/v1/prices', fields, key);
    const id = providerId(p.id);
    if (!id) throw new ProviderCallError('bad_answer');
    return id;
  }
  async function link(
    fields: Record<string, string | number>,
    key: string,
  ): Promise<{ linkId: string; url: string }> {
    const l = await call('POST', '/v1/payment_links', fields, key);
    const linkId = providerId(l.id);
    const url = httpsUrl(l.url);
    if (!linkId || !url) throw new ProviderCallError('bad_answer');
    return { linkId, url };
  }

  return {
    name: 'stripe',
    async createLink({ ourId, amountMinor, currency, description }) {
      const priceId = await price(
        { currency: currency.toLowerCase(), unit_amount: amountMinor, 'product_data[name]': description },
        `crm-link-price-${ourId}`,
      );
      return link(
        {
          'line_items[0][price]': priceId,
          'line_items[0][quantity]': 1,
          'metadata[crm_link]': ourId,
          'payment_intent_data[metadata][crm_link]': ourId,
          // one payment per link: a second visitor sees the link as used
          'restrictions[completed_sessions][limit]': 1,
        },
        `crm-link-${ourId}`,
      );
    },
    async createSubscription({ ourId, termMonths, amountMinor, currency, description }) {
      const priceId = await price(
        {
          currency: currency.toLowerCase(),
          unit_amount: amountMinor,
          'product_data[name]': description,
          'recurring[interval]': 'month',
          'recurring[interval_count]': termMonths,
        },
        `crm-sub-price-${ourId}`,
      );
      return link(
        {
          'line_items[0][price]': priceId,
          'line_items[0][quantity]': 1,
          'metadata[crm_subscription]': ourId,
          'subscription_data[metadata][crm_subscription]': ourId,
          'restrictions[completed_sessions][limit]': 1,
        },
        `crm-sub-${ourId}`,
      );
    },
    async cancelSubscription(subscriptionId) {
      if (!providerId(subscriptionId)) throw new ProviderCallError('rejected');
      await call('DELETE', `/v1/subscriptions/${subscriptionId}`, undefined, undefined);
    },
    async deactivateLink(linkId) {
      if (!providerId(linkId)) throw new ProviderCallError('rejected');
      await call('POST', `/v1/payment_links/${linkId}`, { active: 'false' }, `crm-link-off-${linkId}`);
    },
  };
}

/**
 * The callback check on the exact raw body: `t` within the tolerance of `now` (either side), and one `v1` equal to the hex
 * HMAC-SHA256 of "<t>.<raw body>" under the endpoint secret, compared in constant time.
 */
export function verifyStripeSignature(
  raw: Buffer,
  header: unknown,
  hookSecret: string,
  now: Date,
  toleranceSeconds = STRIPE_TOLERANCE_SECONDS,
): boolean {
  if (typeof header !== 'string' || header.length > 2048 || hookSecret.length === 0) return false;
  let t: number | undefined;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't' && /^[0-9]{1,12}$/.test(v)) t = Number(v);
    else if (k === 'v1') v1.push(v.toLowerCase());
  }
  if (t === undefined || v1.length === 0) return false;
  if (Math.abs(Math.floor(now.getTime() / 1000) - t) > toleranceSeconds) return false;
  const expected = createHmac('sha256', hookSecret)
    .update(Buffer.concat([Buffer.from(`${t}.`, 'utf8'), raw]))
    .digest('hex');
  return v1.some((sig) => hexEqual(expected, sig));
}

const subscriptionOfInvoice = (inv: Obj): string | undefined => {
  const parent = isObj(inv.parent) ? inv.parent : undefined;
  const details = parent && isObj(parent.subscription_details) ? parent.subscription_details : undefined;
  return providerId(details?.subscription) ?? providerId(inv.subscription);
};
const metadataOfInvoice = (inv: Obj): Obj | undefined => {
  const parent = isObj(inv.parent) ? inv.parent : undefined;
  const details = parent && isObj(parent.subscription_details) ? parent.subscription_details : undefined;
  if (details && isObj(details.metadata)) return details.metadata;
  return isObj(inv.subscription_details) && isObj(inv.subscription_details.metadata)
    ? inv.subscription_details.metadata
    : undefined;
};

/** A verified callback in our words, or null for an event we do not act on. Only ids, the amount and the currency are read. */
export function parseStripeEvent(body: unknown): ProviderEvent | null {
  if (!isObj(body) || !isObj(body.data) || !isObj(body.data.object)) return null;
  const eventId = providerId(body.id);
  const type = body.type;
  if (!eventId || typeof type !== 'string' || !/^[a-z][a-z_.]{1,63}$/.test(type)) return null;
  const o = body.data.object;
  const base = {
    provider: 'stripe' as const,
    eventId,
    type,
    ...(typeof body.livemode === 'boolean' ? { live: body.livemode } : {}),
    ...(typeof body.created === 'number' && Number.isSafeInteger(body.created)
      ? { createdAt: body.created }
      : {}),
  };
  switch (type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const linkId = providerId(o.payment_link);
      if (!linkId) return null;
      // the payment link's metadata is copied onto the sessions it makes
      const linkHint = isObj(o.metadata) ? o.metadata.crm_link : undefined;
      const ourLinkHint = typeof linkHint === 'string' ? linkHint : undefined;
      if (o.mode === 'subscription') {
        const subscriptionId = providerId(o.subscription);
        return subscriptionId ? { ...base, kind: 'subscription_bound', linkId, subscriptionId } : null;
      }
      // a delayed method (a bank transfer) completes the session unpaid; its async_payment_succeeded comes later
      if (o.mode !== 'payment' || o.payment_status !== 'paid') return null;
      const paymentId = providerId(o.payment_intent) ?? providerId(o.id);
      const amountMinor = minorAmount(o.amount_total);
      const currency = currencyCode(o.currency);
      if (!paymentId || amountMinor === undefined || !currency) return null;
      return { ...base, kind: 'link_paid', linkId, paymentId, amountMinor, currency, ourLinkHint };
    }
    case 'invoice.paid':
    case 'invoice.payment_failed': {
      const subscriptionId = subscriptionOfInvoice(o);
      if (!subscriptionId) return null;
      const hint = metadataOfInvoice(o)?.crm_subscription;
      const ourSubscriptionHint = typeof hint === 'string' ? hint : undefined;
      if (type === 'invoice.payment_failed')
        return { ...base, kind: 'charge_failed', subscriptionId, ourSubscriptionHint };
      const paymentId = providerId(o.id);
      const amountMinor = minorAmount(o.amount_paid);
      const currency = currencyCode(o.currency);
      if (!paymentId || amountMinor === undefined || !currency) return null;
      return {
        ...base,
        kind: 'charge_paid',
        subscriptionId,
        paymentId,
        amountMinor,
        currency,
        ourSubscriptionHint,
      };
    }
    case 'customer.subscription.deleted': {
      const subscriptionId = providerId(o.id);
      return subscriptionId ? { ...base, kind: 'subscription_ended', subscriptionId } : null;
    }
    default:
      return null;
  }
}
