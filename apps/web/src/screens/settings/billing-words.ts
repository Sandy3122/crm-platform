// Plain words for the Billing screen (M11-16). The API answers with dates, codes and minor units; an administrator
// reads what the bundle is, how long it runs and what each invoice is. Every string goes through t() with its own id.
import { formatDateOnly, formatMoney } from '@/lib/format';
import { t } from '@/records/t';
import type { BillingBundle, BillingInvoice } from './billing-data';
import { lastDay } from './billing-rules';

export const termWord = (months: BillingBundle['term_months']): string =>
  t('billing.term', '{months, plural, one {# month} other {# months}}', { months });

export const daysWord = (days: number): string =>
  days <= 0
    ? t('billing.days.none', 'None')
    : t('billing.days', '{days, plural, one {# day} other {# days}}', { days });

export const paymentWord = (state: BillingBundle['payment_state']): string =>
  state === 'recorded_paid'
    ? t('billing.payment.paid', 'Paid')
    : t('billing.payment.unpaid', 'Payment not recorded yet');

export const invoiceStateWord = (state: BillingInvoice['state']): string =>
  state === 'void' ? t('billing.invoice.void', 'Void') : t('billing.invoice.issued', 'Issued');

export const periodWord = (invoice: Pick<BillingInvoice, 'period_start' | 'period_end'>): string =>
  t('billing.invoice.period', '{start} to {end}', {
    start: formatDateOnly(invoice.period_start),
    // period_end is the first day after the period, like ends_on: the invoice covers up to the day before
    end: formatDateOnly(lastDay(invoice.period_end)),
  });

export const amountWord = (invoice: Pick<BillingInvoice, 'amount_minor' | 'currency'>): string =>
  formatMoney(invoice.amount_minor, invoice.currency);

/** The sentence under the bundle when it is time to act. Never a button: the operator records every renewal. */
export const renewWord = (ended: boolean, endsOn: string): string => {
  const date = formatDateOnly(lastDay(endsOn));
  return ended
    ? t('billing.renew.ended', 'Your bundle ended on {date}. Ask your platform operator to renew.', { date })
    : t('billing.renew.soon', 'Your bundle ends on {date}. Ask your platform operator to renew.', { date });
};

export const renewalWord = (startsOn: string): string =>
  t('billing.renewal', 'A renewal is recorded. It starts on {date}.', { date: formatDateOnly(startsOn) });

export const upcomingWord = (startsOn: string): string =>
  t('billing.upcoming', 'This bundle starts on {date}.', { date: formatDateOnly(startsOn) });
