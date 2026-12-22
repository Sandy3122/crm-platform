// What the Billing screen decides from the numbers (M11-16). Pure functions, no words and no DOM, so the rules are
// checked in plain node (billing-rules.test.ts). The thresholds are the server's own: renewal reminders go out at 30,
// 7 and 1 days before the end, and the screen starts saying so at 30.
import type { BillingBundle, BillingInvoice } from './billing-data';

/** The screen tells the administrator to renew when this many days or fewer are left. */
export const RENEW_WITHIN_DAYS = 30;

/** upcoming: not started yet. running: today is inside it. ended: its last day has passed. */
export type BundlePhase = 'upcoming' | 'running' | 'ended';

/** Today's date (YYYY-MM-DD) in UTC, the day the server counts days from. */
export const todayUtc = (now: number): string => new Date(now).toISOString().slice(0, 10);

/** A date (YYYY-MM-DD, UTC) a number of days later; an input that is not a date comes back as it is. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return date;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** `ends_on` is the first day NOT covered, so the last covered day is the one before it (YYYY-MM-DD, UTC). */
export const lastDay = (endsOn: string): string => addDays(endsOn, -1);

/**
 * Where the bundle stands. The server counts the days left from its own clock, so the page trusts that count and not
 * the browser's date (a wrong device clock must not turn a running bundle into an ended one): 0 days left means it has
 * ended, and the server's "today" is `ends_on` minus the days left. Only when the server sent no count (it always does
 * for the current bundle) does the browser date stand in.
 */
export function bundlePhase(
  bundle: Pick<BillingBundle, 'starts_on' | 'ends_on' | 'days_left'>,
  browserToday: string,
): BundlePhase {
  const left = bundle.days_left;
  if (left === 0) return 'ended';
  const today = left === undefined ? browserToday : addDays(bundle.ends_on, -left);
  if (today < bundle.starts_on) return 'upcoming';
  return today >= bundle.ends_on ? 'ended' : 'running';
}

/**
 * Should the page say "ask your platform operator to renew"? Yes when the bundle has ended or is 30 days or fewer
 * from its end, and no renewal is recorded yet. A bundle that has not started yet never asks.
 */
export function needsRenewal(phase: BundlePhase, daysLeft: number | undefined, hasRenewal: boolean): boolean {
  if (hasRenewal || phase === 'upcoming') return false;
  if (phase === 'ended') return true;
  return daysLeft !== undefined && daysLeft <= RENEW_WITHIN_DAYS;
}

export type PaymentTone = 'success' | 'warning';

/** Paid is shown as success, "not recorded yet" as a warning; the word always says it, the colour never alone. */
export const paymentTone = (state: BillingBundle['payment_state']): PaymentTone =>
  state === 'recorded_paid' ? 'success' : 'warning';

/** A void invoice is struck off by a later correction; it is listed, never hidden, so the numbers stay whole. */
export const invoiceIsVoid = (invoice: Pick<BillingInvoice, 'state'>): boolean => invoice.state === 'void';
