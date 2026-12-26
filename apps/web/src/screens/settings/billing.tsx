// Settings > Workspace > Billing (M11-16). API: GET /v1/billing (`billing.view`). It answers three plain questions for
// an administrator: which bundle is my workspace on, how long does it run, and what has been invoiced. Nothing here
// changes anything by hand: the platform operator records every bundle, renewal and payment. A person holding
// `billing.pay` also sees "Pay online" (M17-14, billing-online.tsx): a due bundle is paid on the provider's own page and
// automatic renewal is turned on or off there; no card field ever appears here. When time is short it says who to ask.
//
// Designed states: loading (a skeleton shaped like the bundle card and the invoice table), error with a retry, not
// permitted (403), nothing set up yet (the operator has recorded no bundle), invoices but no bundle, a bundle that
// has not started, one that is ending soon, one that has ended, a renewal that is already recorded, no invoices yet,
// and the time the numbers were read. Where the bundle stands comes from the days left the server counted, not from
// the browser's date.
import { Info, ReceiptText, TriangleAlert } from 'lucide-react';
import type { ComponentType } from 'react';
import { RecordSection } from '@/components/patterns/record-page';
import { Badge } from '@/components/ui/badge';
import {
  EmptyState,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
} from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icon';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatDateOnly, formatDateTime } from '@/lib/format';
import { cn } from '@/lib/utils';
import { RecordList } from '@/records/record-states';
import { t } from '@/records/t';
import { type Billing, type BillingBundle, useBilling } from './billing-data';
import { PayOnline } from './billing-online';
import { bundlePhase, invoiceIsVoid, lastDay, needsRenewal, paymentTone, todayUtc } from './billing-rules';
import {
  amountWord,
  daysWord,
  invoiceStateWord,
  paymentWord,
  periodWord,
  renewalWord,
  renewWord,
  termWord,
  upcomingWord,
} from './billing-words';
import { SettingsPage } from './frame';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';

/** warning: time is short or has run out (an amber panel and a warning triangle); info: nothing is wrong. */
const TONES = {
  warning: {
    panel:
      'border-[color-mix(in_srgb,var(--color-warning)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_8%,transparent)]',
    icon: 'text-[var(--color-warning)]',
    glyph: TriangleAlert,
    name: 'TriangleAlert',
  },
  info: {
    panel:
      'border-[color-mix(in_srgb,var(--color-info)_30%,transparent)] bg-[color-mix(in_srgb,var(--color-info)_8%,transparent)]',
    icon: 'text-[var(--color-info)]',
    glyph: Info,
    name: 'Info',
  },
} satisfies Record<string, { panel: string; icon: string; glyph: ComponentType; name: string }>;

// The sentence carries the meaning; the colour and the shape of the icon only back it up.
function Note({ name, tone, children }: { name: string; tone: keyof typeof TONES; children: string }) {
  const look = TONES[tone];
  return (
    <p
      data-note={name}
      data-tone={tone}
      className={cn(
        'flex items-start gap-2 rounded-[var(--radius-panel)] border px-4 py-3 text-[length:var(--text-sm)] text-[var(--color-ink)]',
        look.panel,
      )}
    >
      <Icon icon={look.glyph} name={look.name} className={cn('mt-0.5 size-4 shrink-0', look.icon)} />
      <span>{children}</span>
    </p>
  );
}

function BundleSection({
  bundle,
  next,
  now,
}: {
  bundle: BillingBundle;
  next: BillingBundle | null;
  now: number;
}) {
  const phase = bundlePhase(bundle, todayUtc(now));
  const renew = needsRenewal(phase, bundle.days_left, next !== null);
  const left =
    phase === 'running'
      ? daysWord(bundle.days_left ?? 0)
      : phase === 'ended'
        ? t('billing.ended', 'Ended')
        : t('billing.notStarted', 'Not started');
  return (
    <RecordSection stacked title={t('billing.bundle.title', 'Current bundle')} data-phase={phase}>
      <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-5">
        <div>
          <dt className={QUIET}>{t('billing.bundle.term', 'Length')}</dt>
          <dd className="font-medium text-[var(--color-ink)]">{termWord(bundle.term_months)}</dd>
        </div>
        <div>
          <dt className={QUIET}>{t('billing.bundle.starts', 'Starts')}</dt>
          <dd className="font-medium text-[var(--color-ink)]">{formatDateOnly(bundle.starts_on)}</dd>
        </div>
        <div>
          <dt className={QUIET}>{t('billing.bundle.ends', 'Last day')}</dt>
          <dd className="font-medium text-[var(--color-ink)]" data-last-day>
            {formatDateOnly(lastDay(bundle.ends_on))}
          </dd>
        </div>
        <div>
          <dt className={QUIET}>{t('billing.bundle.left', 'Days left')}</dt>
          <dd className="font-medium tabular-nums text-[var(--color-ink)]" data-days-left>
            {left}
          </dd>
        </div>
        <div>
          <dt className={QUIET}>{t('billing.bundle.payment', 'Payment')}</dt>
          <dd data-payment={bundle.payment_state}>
            <Badge variant={paymentTone(bundle.payment_state)} className="whitespace-nowrap">
              {paymentWord(bundle.payment_state)}
            </Badge>
          </dd>
        </div>
      </dl>
      {phase === 'upcoming' ? (
        <Note name="upcoming" tone="info">
          {upcomingWord(bundle.starts_on)}
        </Note>
      ) : null}
      {renew ? (
        <Note name="renew" tone="warning">
          {renewWord(phase === 'ended', bundle.ends_on)}
        </Note>
      ) : null}
      {next ? (
        <Note name="renewal" tone="info">
          {renewalWord(next.starts_on)}
        </Note>
      ) : null}
    </RecordSection>
  );
}

function InvoiceSection({ invoices }: { invoices: Billing['invoices'] }) {
  return (
    <RecordSection
      title={t('billing.invoices.title', 'Invoices')}
      description={t(
        'billing.invoices.description',
        'Recorded by your platform operator, including what you pay online.',
      )}
    >
      {invoices.length === 0 ? (
        <p className={QUIET}>{t('billing.invoices.none', 'No invoices have been recorded yet.')}</p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <TableCaption className="sr-only">{t('billing.invoices.title', 'Invoices')}</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('billing.invoice.number', 'Invoice')}</TableHead>
                <TableHead scope="col">{t('billing.invoice.periodHead', 'Period')}</TableHead>
                <TableHead scope="col" className="text-end">
                  {t('billing.invoice.amount', 'Amount')}
                </TableHead>
                <TableHead scope="col">{t('billing.invoice.state', 'State')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {invoices.map((invoice) => {
                const voided = invoiceIsVoid(invoice);
                return (
                  <TableRow key={invoice.number} data-invoice={invoice.number} data-state={invoice.state}>
                    <TableCell className="tabular-nums">{invoice.number}</TableCell>
                    <TableCell>{periodWord(invoice)}</TableCell>
                    <TableCell
                      className={cn(
                        'text-end tabular-nums',
                        voided && 'text-[var(--color-muted)] line-through',
                      )}
                    >
                      {amountWord(invoice)}
                    </TableCell>
                    <TableCell>
                      <Badge variant={voided ? 'secondary' : 'outline'} className="whitespace-nowrap">
                        {invoiceStateWord(invoice.state)}
                      </Badge>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </RecordSection>
  );
}

function Body({ billing, readAt }: { billing: Billing; readAt: number }) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <>
      {billing.bundle ? (
        <BundleSection bundle={billing.bundle} next={billing.next_bundle} now={readAt} />
      ) : (
        <RecordSection stacked title={t('billing.bundle.title', 'Current bundle')} data-phase="none">
          <p className={QUIET}>
            {t(
              'billing.bundle.none',
              'No bundle is recorded for this workspace yet. Ask your platform operator.',
            )}
          </p>
        </RecordSection>
      )}
      <PayOnline current={billing.bundle} next={billing.next_bundle} invoices={billing.invoices} />
      <InvoiceSection invoices={billing.invoices} />
      <p className={QUIET}>
        {t('billing.asOf', 'Read at {time}', { time: formatDateTime(new Date(readAt).toISOString(), zone) })}
      </p>
    </>
  );
}

function Nothing() {
  return (
    <EmptyState data-state="none">
      <EmptyStateIcon>
        <Icon icon={ReceiptText} name="ReceiptText" />
      </EmptyStateIcon>
      <EmptyStateTitle>{t('billing.none.title', 'No billing is set up yet')}</EmptyStateTitle>
      <EmptyStateDescription>
        {t(
          'billing.none.description',
          'Your platform operator handles billing for this workspace. Ask them if you have a question.',
        )}
      </EmptyStateDescription>
    </EmptyState>
  );
}

/** Loading: the same shape as the page (a bundle card of five facts, then the invoice table), so nothing jumps. */
function BillingSkeleton() {
  return (
    <div aria-busy="true" data-state="loading" className="flex flex-col gap-6">
      <span className="sr-only">{t('billing.loading', 'Loading billing')}</span>
      <div className="flex flex-col gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-6">
        <Skeleton className="h-5 w-40" />
        <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-5">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="flex flex-col gap-2">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-5 w-24" />
            </div>
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-6">
        <Skeleton className="h-5 w-28" />
        {[0, 1, 2].map((i) => (
          <div key={i} className="flex items-center gap-4">
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-4 w-1/3" />
            <Skeleton className="ms-auto h-4 w-24" />
            <Skeleton className="h-5 w-16 rounded-[var(--radius-full)]" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function Component() {
  const query = useBilling();
  const billing = query.data;
  return (
    <SettingsPage
      title={t('billing.title', 'Billing')}
      description={t(
        'billing.description',
        'The bundle your workspace is on, how long it runs and the invoices recorded for it.',
      )}
    >
      {query.status === 'pending' ? (
        <BillingSkeleton />
      ) : (
        <RecordList
          query={query}
          isEmpty={!billing?.bundle && (billing?.invoices.length ?? 0) === 0}
          empty={<Nothing />}
          padded={false}
        >
          {billing ? <Body billing={billing} readAt={query.dataUpdatedAt} /> : null}
        </RecordList>
      )}
    </SettingsPage>
  );
}
