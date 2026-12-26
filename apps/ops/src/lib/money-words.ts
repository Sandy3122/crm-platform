// The words of the money screens (M17-11 to M17-13). Codes are always shown as words; a code the screen does not know is
// shown as a plain "check this" sentence, never as the code itself.

import { OpsError } from '@ops/api/client';
import type { PaymentLink, PaymentState, ProviderName, RenewalState } from '@ops/api/money';
import { problemWords } from '@ops/lib/problem-words';
import { t } from '@ops/lib/t';

export const providerWord = (p: ProviderName): string =>
  p === 'razorpay' ? t('ops.money.provider.razorpay', 'Razorpay') : t('ops.money.provider.stripe', 'Stripe');

export function paymentStateWord(s: PaymentState): string {
  if (s === 'recorded_paid') return t('ops.money.paid', 'Paid');
  if (s === 'recorded_unpaid') return t('ops.money.unpaid', 'Not paid yet');
  return t('ops.money.void', 'Replaced by a correction');
}

export const paymentStateTone = (s: PaymentState) =>
  s === 'recorded_paid' ? 'success' : s === 'recorded_unpaid' ? 'warning' : 'secondary';

export function linkStateWord(s: PaymentLink['state']): string {
  switch (s) {
    case 'requested':
      return t('ops.money.link.requested', 'Being made');
    case 'open':
      return t('ops.money.link.open', 'Waiting for payment');
    case 'paid':
      return t('ops.money.link.paid', 'Paid');
    case 'mismatch':
      return t('ops.money.link.mismatch', 'Paid a different amount');
    case 'failed':
      return t('ops.money.link.failed', 'Could not be made');
    case 'cancelled':
      return t('ops.money.link.cancelled', 'Cancelled');
  }
}

export const linkStateTone = (s: PaymentLink['state']) =>
  s === 'paid' ? 'success' : s === 'open' || s === 'requested' ? 'secondary' : 'danger';

export function renewalStateWord(s: RenewalState): string {
  switch (s) {
    case 'requested':
      return t('ops.money.renewal.requested', 'Being set up');
    case 'awaiting_customer':
      return t('ops.money.renewal.awaiting', 'Waiting for the business to agree');
    case 'active':
      return t('ops.money.renewal.active', 'On');
    case 'past_due':
      return t('ops.money.renewal.pastDue', 'On, last charge failed');
    case 'cancel_requested':
      return t('ops.money.renewal.stopping', 'Being turned off');
    case 'cancelled':
      return t('ops.money.renewal.cancelled', 'Off');
    case 'failed':
      return t('ops.money.renewal.failed', 'Could not be set up');
  }
}

export const renewalTone = (s: RenewalState) =>
  s === 'active' ? 'success' : s === 'past_due' || s === 'failed' ? 'danger' : 'secondary';

export function issueWord(reason: string): string {
  const words: Record<string, string> = {
    charge_failed: t('ops.money.issue.chargeFailed', 'An automatic charge failed'),
    amount_mismatch: t('ops.money.issue.amountMismatch', 'Paid a different amount than the invoice'),
    paid_twice: t('ops.money.issue.paidTwice', 'The same bundle was paid twice'),
    charge_after_cancel: t('ops.money.issue.chargeAfterCancel', 'Charged after renewal was turned off'),
    bundle_changed: t('ops.money.issue.bundleChanged', 'Paid for a bundle that was corrected since'),
    unmatched_payment: t('ops.money.issue.unmatched', 'A payment we could not match to a bundle'),
    mode_mismatch: t('ops.money.issue.modeMismatch', 'A test payment arrived while live (or the other way)'),
  };
  return words[reason] ?? t('ops.money.issue.other', 'A payment that needs a look');
}

export type MoneyReasonKind = 'bundle' | 'payment' | 'link' | 'renewal' | 'provider' | 'keys' | 'clear';

/** Reason codes offered on the money forms (the server takes any lower-case code). No reason is chosen in advance. */
export function moneyReasons(kind: MoneyReasonKind): { code: string; label: string }[] {
  const asked = { code: 'customer_request', label: t('ops.reason.customerRequest', 'The business asked') };
  switch (kind) {
    case 'bundle':
      return [
        { code: 'renewal', label: t('ops.reason.renewal', 'The business renewed') },
        { code: 'new_customer', label: t('ops.reason.newCustomer', 'New customer signed up') },
        { code: 'correction', label: t('ops.reason.correction', 'Correcting an earlier entry') },
      ];
    case 'payment':
      return [
        { code: 'bank_transfer', label: t('ops.reason.bankTransfer', 'Paid by bank transfer') },
        { code: 'paid_elsewhere', label: t('ops.reason.paidElsewhere', 'Paid outside the console') },
      ];
    case 'link':
      return [{ code: 'payment_due', label: t('ops.reason.paymentDue', 'The payment is due') }, asked];
    case 'renewal':
      return [
        asked,
        { code: 'payment_problem', label: t('ops.reason.paymentProblem', 'Payments keep failing') },
      ];
    case 'provider':
      return [
        asked,
        { code: 'currency_fit', label: t('ops.reason.currencyFit', 'The other provider fits the currency') },
      ];
    case 'keys':
      return [
        { code: 'first_setup', label: t('ops.reason.firstSetup', 'First setup') },
        { code: 'keys_rotated', label: t('ops.reason.keysRotated', 'The keys were changed') },
        { code: 'going_live', label: t('ops.reason.goingLive', 'Moving from test to live') },
        { code: 'pause_payments', label: t('ops.reason.pausePayments', 'Pausing online payments') },
      ];
    case 'clear':
      return [
        { code: 'refunded', label: t('ops.reason.refunded', 'Refunded') },
        { code: 'recorded_by_hand', label: t('ops.reason.recordedByHand', 'Recorded by hand') },
        { code: 'no_action_needed', label: t('ops.reason.noAction', 'Nothing to do') },
      ];
  }
}

/** A field's error words on the money forms. */
export function moneyFieldWord(field: string, code: string): string {
  if (code === 'required') return t('ops.field.required', 'Fill this in.');
  switch (field) {
    case 'termMonths':
      return t('ops.money.field.term', 'Pick 3, 6 or 12 months.');
    case 'startsOn':
      return t('ops.money.field.start', 'Enter the first day, like 2027-01-01.');
    case 'amountMinor':
    case 'amount':
      return t('ops.money.field.amount', 'Enter an amount above zero, like 1200.00.');
    case 'currency':
      return t('ops.field.currency', 'Enter a three-letter currency code, like AED.');
    case 'ticket':
      return t('ops.field.ticket', 'Use a ticket reference like OPS-1234.');
    case 'apiKeys':
      return t('ops.money.field.keys', 'These keys do not look right. Copy them again from the provider.');
    case 'mode':
      return t('ops.money.field.mode', 'The keys are for the other mode. Pick test or live to match them.');
    default:
      return t('ops.field.invalid', 'Check this value.');
  }
}

/** The words for a refused or failed money action. */
export function moneyProblemWords(e: unknown): string {
  if (e instanceof OpsError && e.code === 'not_found')
    return t('ops.money.problem.gone', 'This business or entry is no longer there. Reload the page.');
  if (e instanceof OpsError && e.code === 'unavailable')
    return t('ops.money.problem.unavailable', 'Online payments are not set up on this server yet.');
  if (e instanceof OpsError && e.code === 'conflict') {
    switch (e.errors[0]?.code) {
      case 'provider_off':
        return t(
          'ops.money.problem.providerOff',
          'Online payments with this provider are off. An owner can turn them on in Platform, Payments. You can still record the payment by hand.',
        );
      case 'keys_missing':
        return t('ops.money.problem.keysMissing', 'Enter both keys before turning the provider on.');
      case 'test_keys_in_production':
      case 'test_mode_in_production':
        return t('ops.money.problem.testInProduction', 'This server takes live keys only.');
      case 'already_paid':
        return t('ops.money.problem.alreadyPaid', 'This bundle is already paid.');
      case 'already_replaced':
        return t(
          'ops.money.problem.replaced',
          'This bundle was replaced by a correction. Use the newer one.',
        );
      case 'overlapping_bundle':
        return t(
          'ops.money.problem.overlap',
          'These dates overlap a bundle already recorded. Start the day the last one ends, or correct that one.',
        );
      case 'nothing_to_pay':
        return t(
          'ops.money.problem.nothingToPay',
          'The invoice of this bundle is zero, so there is nothing to pay.',
        );
      case 'link_open':
        return t(
          'ops.money.problem.linkOpen',
          'This bundle already has a payment link. Send that one again.',
        );
      case 'renewal_on':
        return t('ops.money.problem.renewalOn', 'Automatic renewal is already on.');
      case 'renewal_off':
        return t('ops.money.problem.renewalOff', 'Automatic renewal is already off.');
      case 'unknown_bundle':
        return t('ops.money.problem.unknownBundle', 'That bundle is not in this business. Reload the page.');
      default:
        return t('ops.money.problem.conflict', 'That could not be done in the state the business is in now.');
    }
  }
  return problemWords(e);
}
