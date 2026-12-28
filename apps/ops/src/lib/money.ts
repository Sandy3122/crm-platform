// Money on the console screens (M17-11 to M17-13): amounts are integer minor units on the wire and in the database, the
// operator types and reads them in major units of the currency. Kept free of words and React so it can be tested alone.
import type { BusinessBilling, PanelBundle } from '@ops/api/money';

export const TERMS = [3, 6, 12] as const;
export const CURRENCY = /^[A-Z]{3}$/;

/** How many digits after the point a currency has (AED 2, JPY 0, BHD 3); 2 for a code Intl does not know. */
export function minorDigits(currency: string): number {
  try {
    return (
      new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ??
      2
    );
  } catch {
    return 2;
  }
}

/**
 * A typed amount in major units ("1200", "1,200.50") as integer minor units, or null when it is not a plain positive amount
 * with at most the currency's digits after the point. Never a float multiplication: the digits are joined as text.
 */
export function parseAmount(text: string, currency: string): number | null {
  const clean = text.trim().replace(/[\s,]/g, '');
  const digits = minorDigits(currency);
  const m = /^(\d{1,13})(?:\.(\d*))?$/.exec(clean);
  if (!m) return null;
  const frac = m[2] ?? '';
  if (frac.length > digits) return null;
  const minor = Number(`${m[1]}${frac.padEnd(digits, '0')}`);
  return Number.isSafeInteger(minor) ? minor : null;
}

/** Integer minor units as the major-unit text an input shows ("1200.50"), for a default value. */
export function minorToInput(minor: number, currency: string): string {
  const digits = minorDigits(currency);
  if (digits === 0) return String(minor);
  const s = String(minor).padStart(digits + 1, '0');
  return `${s.slice(0, -digits)}.${s.slice(-digits)}`;
}

/** Bundles that can still be paid: recorded unpaid, not replaced, with an invoice above zero. */
export const dueBundles = (bundles: readonly PanelBundle[]): PanelBundle[] =>
  bundles.filter((b) => b.paymentState === 'recorded_unpaid' && (b.invoice?.amountMinor ?? 0) > 0);

/** Bundles a correction may replace: every one not already replaced. */
export const correctable = (bundles: readonly PanelBundle[]): PanelBundle[] =>
  bundles.filter((b) => b.paymentState !== 'void');

/** The open payment link of a bundle, if any (being made, or open at the provider). */
export const openLinkOf = (billing: BusinessBilling, bundleId: string) =>
  billing.links.find((l) => l.bundleId === bundleId && (l.state === 'requested' || l.state === 'open')) ??
  null;

/** A renewal that is still going (it charges, or is about to). */
export const renewalLive = (billing: BusinessBilling): boolean =>
  billing.renewal !== null &&
  ['requested', 'awaiting_customer', 'active', 'past_due'].includes(billing.renewal.state);

/** The next bundle's suggested start: the day the newest current bundle ends, else today (yyyy-mm-dd, UTC). */
export function nextStart(bundles: readonly PanelBundle[], today: Date = new Date()): string {
  const ends = correctable(bundles)
    .map((b) => b.endsOn)
    .sort();
  return ends.at(-1) ?? today.toISOString().slice(0, 10);
}

/** A value set inside a sentence, isolated from the sentence's direction (the text form of <bdi>). */
export const isolate = (v: string | number): string => `\u2068${v}\u2069`;

/** How long a preview must be on screen before the confirm press counts (a fast double click on Check is not a yes). */
export const CONFIRM_GUARD_MS = 500;

/** The confirm press counts: a preview is shown, and it has been on screen for the guard time. */
export const confirmReady = (previewShownAt: number | null, now: number): boolean =>
  previewShownAt !== null && now - previewShownAt >= CONFIRM_GUARD_MS;
