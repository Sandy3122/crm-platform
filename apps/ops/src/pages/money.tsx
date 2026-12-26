// Money (M17-11, M17-13): every business's invoices, the newest number first, and the payments that need a look. Owner and
// billing; a typed address by another role shows the no-permission state. Business names in the page only, never in the
// address or the tab title.

import { type InvoicePage, money } from '@ops/api/money';
import { PageStates } from '@ops/components/page-states';
import { PaymentIssues } from '@ops/components/payment-issues';
import { dateWord } from '@ops/lib/business-words';
import { isolate } from '@ops/lib/money';
import { moneyProblemWords } from '@ops/lib/money-words';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { canOpen } from '@ops/nav/menu';
import { session } from '@ops/session/store';
import { ReceiptText } from 'lucide-react';
import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { formatMoney } from '@/lib/format';

const PAGE = 50;
const th = 'px-2 py-2 text-start font-medium text-[var(--color-muted)] whitespace-nowrap';
const td = 'px-2 py-2 text-start whitespace-nowrap';

export default function MoneyPage() {
  const me = useSyncExternalStore(session.subscribe, session.get);
  const allowed = canOpen(me?.role, 'money');
  useTitle(t('ops.menu.money', 'Money'));
  const [page, setPage] = useState(1);
  const [data, setData] = useState<InvoicePage | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const caption = useId();

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is Try again
  useEffect(() => {
    if (!allowed) return;
    let live = true;
    // the rows of the page before stay on screen (marked busy) while the next one loads: focus stays on the button
    setLoading(true);
    setFailure(null);
    money.invoices(page, PAGE).then(
      (r) => {
        if (!live) return;
        setData(r);
        setLoading(false);
      },
      (e) => {
        if (!live) return;
        setFailure(moneyProblemWords(e));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
  }, [page, allowed, attempt]);

  const heading = (
    <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">
      {t('ops.menu.money', 'Money')}
    </h1>
  );
  if (!allowed)
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-6">
        {heading}
        <PageStates state={{ kind: 'forbidden' }} />
      </div>
    );

  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE)) : 1;
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      {heading}
      {me?.role === 'owner' ? (
        <Link
          to="/platform/payments"
          className="self-start text-[length:var(--text-sm)] text-[var(--color-accent)] underline-offset-4 hover:underline"
        >
          {t('ops.money.providersLink', 'Payment providers: keys and on or off')}
        </Link>
      ) : null}
      <section className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4">
        <h2 className="text-[length:var(--text-lg)] font-medium">
          {t('ops.money.issues', 'Payments that need a look')}
        </h2>
        <PaymentIssues />
      </section>

      <section className="flex flex-col gap-3">
        <h2 id={caption} className="text-[length:var(--text-lg)] font-medium">
          {t('ops.money.invoices', 'Invoices of every business')}
        </h2>
        {failure ? (
          <PageStates
            state={{ kind: 'error', description: failure, onRetry: () => setAttempt((n) => n + 1) }}
          />
        ) : data === null ? (
          <PageStates state={{ kind: 'loading' }} />
        ) : data.items.length === 0 ? (
          <PageStates
            state={{
              kind: 'empty',
              title: t('ops.money.invoices.none', 'No invoices yet'),
              description: t(
                'ops.money.invoices.noneHelp',
                'Invoices appear here when a bundle is recorded on a business’s page.',
              ),
              icon: <Icon icon={ReceiptText} name="ReceiptText" />,
            }}
          />
        ) : (
          <>
            {data.unreadable > 0 ? (
              <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-warning)]">
                {t(
                  'ops.money.invoices.partial',
                  '{count, plural, one {# business could not be read just now and is left out.} other {# businesses could not be read just now and are left out.}}',
                  { count: data.unreadable },
                )}
              </p>
            ) : null}
            {!data.complete ? (
              <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-warning)]">
                {t(
                  'ops.money.invoices.incomplete',
                  'Only the first businesses are listed here. Open a business to see all of its invoices.',
                )}
              </p>
            ) : null}
            <section
              aria-labelledby={caption}
              aria-busy={loading || undefined}
              className="max-w-full overflow-x-auto rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] focus-visible:outline-2 focus-visible:outline-[color:var(--color-focus)]"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling table region must be reachable by keyboard
              tabIndex={0}
            >
              <table className="w-full text-[length:var(--text-sm)]">
                <thead>
                  <tr className="border-b border-[var(--color-line)]">
                    <th scope="col" className={th}>
                      {t('ops.money.col.invoice', 'Invoice')}
                    </th>
                    <th scope="col" className={th}>
                      {t('ops.money.col.business', 'Business')}
                    </th>
                    <th scope="col" className={th}>
                      {t('ops.money.col.period', 'Period')}
                    </th>
                    <th scope="col" className={th}>
                      {t('ops.money.col.amount', 'Amount')}
                    </th>
                    <th scope="col" className={th}>
                      {t('ops.business.bundle.payment', 'Payment')}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--color-line)]">
                  {data.items.map((i) => (
                    <tr key={i.number}>
                      <th scope="row" className={`${td} font-medium tabular-nums`}>
                        <span dir="ltr">{`#${i.number}`}</span>
                      </th>
                      <td className={td}>
                        <Link
                          to={`/businesses/${i.businessId}`}
                          className="text-[var(--color-accent)] underline-offset-4 hover:underline"
                        >
                          {i.businessName}
                        </Link>
                      </td>
                      <td className={td}>
                        {t('ops.money.period', '{from} to {to}', {
                          from: isolate(dateWord(i.periodStart)),
                          to: isolate(dateWord(i.periodEnd)),
                        })}
                      </td>
                      <td className={`${td} tabular-nums`}>{formatMoney(i.amountMinor, i.currency)}</td>
                      <td className={td}>
                        {i.state === 'void' ? (
                          <Badge variant="secondary">{t('ops.money.void', 'Replaced by a correction')}</Badge>
                        ) : i.paid ? (
                          <Badge variant="success">{t('ops.money.paid', 'Paid')}</Badge>
                        ) : (
                          <Badge variant="warning">{t('ops.money.unpaid', 'Not paid yet')}</Badge>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
            <nav
              aria-label={t('ops.money.pages', 'Invoice pages')}
              className="flex items-center justify-between gap-2"
            >
              <Button
                variant="outline"
                aria-disabled={page <= 1 || loading || undefined}
                onPress={() => {
                  if (page > 1 && !loading) setPage((p) => p - 1);
                }}
              >
                {t('ops.list.previous', 'Previous')}
              </Button>
              <span className="text-[length:var(--text-sm)] text-[var(--color-muted)] tabular-nums">
                {t('ops.list.pageOf', 'Page {page} of {pages}', { page, pages })}
              </span>
              <Button
                variant="outline"
                aria-disabled={page >= pages || loading || undefined}
                onPress={() => {
                  if (page < pages && !loading) setPage((p) => p + 1);
                }}
              >
                {t('ops.list.next', 'Next')}
              </Button>
            </nav>
          </>
        )}
      </section>
    </div>
  );
}
