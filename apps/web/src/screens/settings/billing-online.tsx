// Settings > Billing, "Pay online" (M17-14). Shown only to a person holding `billing.pay` (tenant admin by default) and
// only when the read answers. "Pay now" asks the provider for a payment page for a due bundle; the page opens in a new tab
// on the provider's own site, so no card data enters the CRM. The renewal switch turns automatic renewal on (the provider
// then asks the business to agree on its page) or off. With the provider off both refuse, and the reason is said in words.
import { ExternalLink } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ApiError } from '@/api/client';
import { RecordSection } from '@/components/patterns/record-page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Switch } from '@/components/ui/switch';
import { formatDateOnly, formatMoney } from '@/lib/format';
import { t } from '@/records/t';
import type { Billing, BillingBundle } from './billing-data';
import { useBillingOnline, usePay, useRenewal } from './billing-online-data';
import { type BillingOnline, invoiceOf, payableBundles, payStep, renewalOn } from './billing-online-rules';
import { lastDay } from './billing-rules';
import { termWord } from './billing-words';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
/** a value inside a sentence keeps its own direction (dates and amounts in right-to-left text) */
const iso = (v: string) => `\u2068${v}\u2069`;
const LINK =
  'inline-flex items-center gap-1 text-[length:var(--text-sm)] font-medium text-[var(--color-accent)] underline-offset-4 hover:underline';

/** The refusal in words; the code itself is never shown. */
export function refusalWord(e: unknown): string {
  const code = e instanceof ApiError ? (e.fieldErrors[0]?.code ?? e.code) : 'unknown';
  switch (code) {
    case 'provider_off':
      return t(
        'billing.pay.off',
        'Online payment is switched off for now. Ask your platform operator, or pay them as before.',
      );
    case 'already_paid':
    case 'nothing_to_pay':
      return t('billing.pay.paid', 'This bundle is already paid.');
    case 'already_replaced':
      return t('billing.pay.replaced', 'This bundle was replaced. Refresh the page to see the current one.');
    case 'no_bundle':
      return t('billing.renewal.noBundle', 'Automatic renewal needs a current bundle with an invoice.');
    case 'renewal_on':
      return t('billing.renewal.alreadyOn', 'Automatic renewal is already on.');
    case 'renewal_off':
      return t('billing.renewal.alreadyOff', 'Automatic renewal is already off.');
    case 'forbidden':
      return t('billing.pay.forbidden', 'You do not have permission to pay or change renewal.');
    default:
      return t('billing.pay.failed', 'That did not work. Try again in a moment.');
  }
}

const RENEWAL_WORDS = {
  requested: () => t('billing.renewal.requested', 'Being set up'),
  awaiting_customer: () => t('billing.renewal.awaiting', 'Waiting for you to agree'),
  active: () => t('billing.renewal.active', 'On'),
  past_due: () => t('billing.renewal.pastDue', 'Last charge failed'),
  cancel_requested: () => t('billing.renewal.cancelling', 'Being turned off'),
  cancelled: () => t('billing.renewal.cancelled', 'Off'),
  failed: () => t('billing.renewal.failed', 'Could not be set up'),
} satisfies Record<NonNullable<BillingOnline['renewal']>['state'], () => string>;

function PayBundle({
  bundle,
  online,
  invoices,
}: {
  bundle: BillingBundle;
  online: BillingOnline;
  invoices: Billing['invoices'];
}) {
  const pay = usePay();
  const step = payStep(online, bundle.id);
  const open = useRef<HTMLAnchorElement>(null);
  const was = useRef(step.kind);
  // when the page becomes ready, move focus to its link so the person hears it and can open it at once
  useEffect(() => {
    if (step.kind === 'open' && was.current !== 'open') open.current?.focus();
    was.current = step.kind;
  }, [step.kind]);
  const invoice = invoiceOf(bundle, invoices);
  const dates = {
    term: iso(termWord(bundle.term_months)),
    from: iso(formatDateOnly(bundle.starts_on)),
    to: iso(formatDateOnly(lastDay(bundle.ends_on))),
  };
  const period = invoice
    ? t('billing.pay.periodAmount', '{amount} for {term}, {from} to {to}', {
        ...dates,
        amount: iso(formatMoney(invoice.amount_minor, invoice.currency)),
      })
    : t('billing.pay.period', '{term}, {from} to {to}', dates);
  return (
    <li data-pay={bundle.id} className="flex flex-wrap items-center gap-3">
      <span className="text-[var(--color-ink)]">{period}</span>
      {step.kind === 'open' ? (
        <a ref={open} href={step.url} target="_blank" rel="noopener noreferrer" className={LINK}>
          {t('billing.pay.open', 'Open the payment page')}
          <Icon icon={ExternalLink} name="ExternalLink" className="size-3.5" />
          <span className="sr-only">{t('billing.pay.newTab', '(opens in a new tab)')}</span>
        </a>
      ) : step.kind === 'wait' ? (
        <span role="status" className={QUIET}>
          {t('billing.pay.making', 'Making the payment page…')}
        </span>
      ) : (
        <Button
          size="sm"
          aria-disabled={pay.isPending || undefined}
          onPress={() => {
            if (!pay.isPending) pay.mutate(bundle.id);
          }}
        >
          {pay.isPending ? t('billing.pay.asking', 'Asking…') : t('billing.pay.now', 'Pay now')}
        </Button>
      )}
      {pay.isError ? (
        <span role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {refusalWord(pay.error)}
        </span>
      ) : null}
    </li>
  );
}

function Renewal({ online }: { online: BillingOnline }) {
  const renewal = useRenewal();
  const on = renewalOn(online);
  const [asked, setAsked] = useState<boolean | null>(null);
  const r = online.renewal;
  return (
    <div className="flex flex-col gap-2" data-renewal={r?.state ?? 'none'}>
      <Switch
        isSelected={asked ?? on}
        isReadOnly={renewal.isPending}
        onChange={(next) => {
          setAsked(next);
          renewal.mutate(next, { onSettled: () => setAsked(null) });
        }}
      >
        {t('billing.renewal.switch', 'Renew automatically')}
      </Switch>
      <p className={QUIET}>
        {r ? (
          <>
            <Badge variant={on ? 'success' : 'secondary'} className="me-2 whitespace-nowrap">
              {RENEWAL_WORDS[r.state]()}
            </Badge>
            {t('billing.renewal.terms', 'Every {term}, {amount}.', {
              term: iso(termWord(r.term_months)),
              amount: iso(formatMoney(r.amount_minor, r.currency)),
            })}
          </>
        ) : (
          t(
            'billing.renewal.explain',
            'Your current bundle is charged again when it ends. You can turn this off at any time.',
          )
        )}
      </p>
      {r?.state === 'awaiting_customer' && r.url ? (
        <a href={r.url} target="_blank" rel="noopener noreferrer" className={LINK}>
          {t('billing.renewal.agree', 'Agree on the payment page')}
          <Icon icon={ExternalLink} name="ExternalLink" className="size-3.5" />
          <span className="sr-only">{t('billing.pay.newTab', '(opens in a new tab)')}</span>
        </a>
      ) : null}
      {renewal.isError ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {refusalWord(renewal.error)}
        </p>
      ) : null}
    </div>
  );
}

/** The whole "Pay online" section; nothing when this person may not pay (403); any other failure says so, with Try again. */
export function PayOnline({
  current,
  next,
  invoices,
}: {
  current: BillingBundle | null;
  next: BillingBundle | null;
  invoices: Billing['invoices'];
}) {
  const query = useBillingOnline();
  const online = query.data;
  if (query.isError && !(query.error instanceof ApiError && query.error.status === 403))
    return (
      <RecordSection stacked title={t('billing.pay.title', 'Pay online')}>
        <div className="flex flex-wrap items-center gap-3" data-state="error">
          <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
            {t('billing.pay.readFailed', 'Online payment could not be loaded just now.')}
          </p>
          <Button size="sm" variant="outline" onPress={() => void query.refetch()}>
            {t('billing.pay.retry', 'Try again')}
          </Button>
        </div>
      </RecordSection>
    );
  if (!online) return null;
  const due = payableBundles(current, next);
  return (
    <RecordSection
      stacked
      title={t('billing.pay.title', 'Pay online')}
      description={
        online.provider?.enabled
          ? t(
              'billing.pay.description',
              'Payment is taken on the provider’s own page. No card details are kept here.',
            )
          : t(
              'billing.pay.off',
              'Online payment is switched off for now. Ask your platform operator, or pay them as before.',
            )
      }
    >
      {due.length === 0 ? (
        <p className={QUIET}>{t('billing.pay.nothing', 'Nothing is waiting to be paid.')}</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {due.map((b) => (
            <PayBundle key={b.id} bundle={b} online={online} invoices={invoices} />
          ))}
        </ul>
      )}
      <Renewal online={online} />
    </RecordSection>
  );
}
