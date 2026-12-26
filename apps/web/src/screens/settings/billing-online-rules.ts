// What "Pay online" shows (M17-14), kept free of words and React so it can be tested on its own. The server decides every
// refusal; this only picks which bundle can be paid, what its link is doing, and whether renewal is on.
import type { components } from '@/api/schema.gen';

export type BillingOnline = components['schemas']['BillingOnline'];
export type OnlineLink = components['schemas']['BillingPaymentLink'];
type Bundle = components['schemas']['BillingBundle'];
type Invoice = components['schemas']['BillingInvoice'];

/** The bundles that can be paid now: the current and the next one, each only while recorded unpaid. */
export function payableBundles(current: Bundle | null, next: Bundle | null): Bundle[] {
  return [current, next].filter((b): b is Bundle => b !== null && b.payment_state === 'recorded_unpaid');
}

/** What the business can do for one bundle: pay (no link yet), wait (being made), or open the provider's page. */
export type PayStep = { kind: 'pay' } | { kind: 'wait' } | { kind: 'open'; url: string };

export function payStep(online: BillingOnline, bundleId: string): PayStep {
  const link = online.links.find((l) => l.bundle_id === bundleId);
  if (!link) return { kind: 'pay' };
  if (link.state === 'open' && link.url) return { kind: 'open', url: link.url };
  return { kind: 'wait' };
}

/** Renewal is on (it charges, or is about to): the switch shows on. Being turned off shows off. */
export const renewalOn = (online: BillingOnline): boolean =>
  online.renewal !== null &&
  ['requested', 'awaiting_customer', 'active', 'past_due'].includes(online.renewal.state);

/** Something is being made at the provider: read again in a few seconds until it is ready. */
export const waiting = (online: BillingOnline | undefined): boolean =>
  online !== undefined &&
  (online.links.some((l) => l.state === 'requested') || online.renewal?.state === 'requested');

/** The invoice that still counts for a bundle (same period, issued), for its amount; null when none is listed. */
export function invoiceOf(bundle: Bundle, invoices: readonly Invoice[]): Invoice | null {
  return (
    invoices.find(
      (i) => i.state === 'issued' && i.period_start === bundle.starts_on && i.period_end === bundle.ends_on,
    ) ?? null
  );
}
