// Home (M17-09): the businesses that need a person's decision (decision-due, every role): a bundle ended without a new one,
// or a suspension reached its decision day. Nothing changes by itself on that day (PADR-098); this list is where a person
// sees it. Business names are in the page only; the links carry the id, never the name.

import { type DecisionDueItem, lifecycle } from '@ops/api/business-actions';
import { PageStates } from '@ops/components/page-states';
import { PaymentIssues } from '@ops/components/payment-issues';
import { Badge } from '@ops/components/tone-badge';
import { stateTone } from '@ops/lib/business-filters';
import { dateWord, stateWord } from '@ops/lib/business-words';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { menuWords } from '@ops/nav/menu-words';
import { CircleCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { Icon } from '@/components/ui/icon';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

type Load = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; items: DecisionDueItem[] };

export function HomePage() {
  const words = menuWords('home');
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useTitle(words.label);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is Try again
  useEffect(() => {
    let live = true;
    setLoad({ kind: 'loading' });
    lifecycle.decisionDue().then(
      (r) => live && setLoad({ kind: 'ready', items: r.items }),
      () => live && setLoad({ kind: 'error' }),
    );
    return () => {
      live = false;
    };
  }, [attempt]);

  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">{words.label}</h1>
      <section aria-labelledby="decision-due-title" className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <h2 id="decision-due-title" className="text-[length:var(--text-lg)] font-medium">
            {t('ops.home.due.title', 'Needs a decision')}
          </h2>
          <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
            {t(
              'ops.home.due.lead',
              'Businesses whose bundle ended without a new one, or whose suspension reached its decision day. Nothing changes by itself: open the business to decide.',
            )}
          </p>
        </div>
        {load.kind === 'loading' ? <PageStates state={{ kind: 'loading' }} /> : null}
        {load.kind === 'error' ? (
          <PageStates state={{ kind: 'error', onRetry: () => setAttempt((n) => n + 1) }} />
        ) : null}
        {load.kind === 'ready' && load.items.length === 0 ? (
          <PageStates
            state={{
              kind: 'empty',
              title: t('ops.home.empty.title', 'Nothing needs a decision'),
              description: t(
                'ops.home.due.empty',
                'When a bundle ends without a new one or a suspension reaches its decision day, the business is listed here.',
              ),
              icon: <Icon icon={CircleCheck} name="CircleCheck" />,
            }}
          />
        ) : null}
        {load.kind === 'ready' && load.items.length > 0 ? (
          <section
            aria-labelledby="decision-due-caption"
            className="overflow-x-auto rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)]"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling table region must be reachable by keyboard
            tabIndex={0}
          >
            <Table>
              <caption id="decision-due-caption" className="sr-only">
                {t(
                  'ops.home.due.caption',
                  '{count, plural, one {# business needs} other {# businesses need}} a decision',
                  {
                    count: load.items.length,
                  },
                )}
              </caption>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">{t('ops.businesses.col.name', 'Business')}</TableHead>
                  <TableHead scope="col">{t('ops.businesses.col.state', 'State')}</TableHead>
                  <TableHead scope="col">{t('ops.home.due.col.ended', 'Bundle ended')}</TableHead>
                  <TableHead scope="col">{t('ops.home.due.col.decision', 'Decision day')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {load.items.map((d) => (
                  <TableRow
                    key={`${d.businessId}-${d.bundleId ?? 'suspension'}`}
                    data-decision={d.businessId}
                  >
                    <th
                      scope="row"
                      className="border-b border-[var(--color-line)] px-3 py-2 text-start font-medium"
                    >
                      <Link
                        to={`/businesses/${d.businessId}`}
                        className="text-[var(--color-accent)] underline-offset-4 hover:underline"
                      >
                        {d.name ?? (
                          <span dir="ltr" className="font-mono">
                            {d.businessId}
                          </span>
                        )}
                      </Link>
                    </th>
                    <TableCell>
                      {d.state ? <Badge variant={stateTone(d.state)}>{stateWord(d.state)}</Badge> : '—'}
                    </TableCell>
                    <TableCell>{dateWord(d.bundleEndedOn)}</TableCell>
                    <TableCell>{dateWord(d.decisionDueOn)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </section>
        ) : null}
        {/* M17-13: open payment matters are part of what needs a decision; every role reads them */}
        <section aria-labelledby="payment-issues-title" className="flex flex-col gap-2">
          <h3 id="payment-issues-title" className="text-[length:var(--text-base)] font-medium">
            {t('ops.home.payments.title', 'Payments that need a look')}
          </h3>
          <PaymentIssues />
        </section>
      </section>
    </div>
  );
}
