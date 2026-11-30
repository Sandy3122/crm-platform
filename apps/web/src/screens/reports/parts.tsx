// Pieces the Reports sections share: the designed states of one section (so one refused or failed report never
// breaks the others), the scrollable table region and the "updating" marker.
import { BarChart3, Clock, Info } from 'lucide-react';
import type { ReactNode } from 'react';
import { ApiError, problemMessage } from '@/api/errors';
import { ErrorState, LoadingState, NotPermittedState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Icon } from '@/components/ui/icon';
import { Table } from '@/components/ui/table';
import { EmptyPlace } from '@/records/display';
import { outcomeOf } from '@/records/outcome';
import { t } from '@/records/t';

interface QueryLike {
  status: 'pending' | 'error' | 'success';
  error: unknown;
  refetch: () => unknown;
}

/** A refused section says so in its own place; any other failure has a retry. */
export function ReportProblem({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (outcomeOf(error) === 'forbidden') {
    return <NotPermittedState resource={t('reports.thisReport', 'this report')} />;
  }
  return (
    <ErrorState
      title={t('reports.error.title', 'We could not load this report')}
      description={
        error instanceof ApiError
          ? problemMessage(error)
          : t('reports.error.offline', 'We could not reach the server. Check your connection and try again.')
      }
      correlationId={error instanceof ApiError ? (error.correlationId ?? undefined) : undefined}
      onRetry={onRetry}
    />
  );
}

/** loading, error (retry), refused and empty for one report; `children` draws the rows. */
export function ReportBody({
  query,
  isEmpty,
  rows = 3,
  empty,
  loading,
  children,
}: {
  query: QueryLike;
  isEmpty: boolean;
  rows?: number;
  /** the empty state of a section whose words are not "choose other months" (the default) */
  empty?: ReactNode;
  /** the loading state of a section that is not a table */
  loading?: ReactNode;
  children: ReactNode;
}) {
  if (query.status === 'pending') return loading ?? <LoadingState variant="table" rows={rows} />;
  if (query.status === 'error')
    return <ReportProblem error={query.error} onRetry={() => void query.refetch()} />;
  if (isEmpty) {
    if (empty) return <>{empty}</>;
    return (
      <EmptyPlace
        icon={BarChart3}
        iconName="BarChart3"
        title={t('reports.empty.title', 'Nothing to show for these months')}
        description={t('reports.empty.description', 'Choose other months to look at.')}
      />
    );
  }
  return <>{children}</>;
}

/**
 * A table that can scroll sideways: a named region that takes keyboard focus, so a keyboard user can scroll it
 * (WCAG 2.1.1). The table inside carries its own caption.
 */
export function TableRegion({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable (WCAG 2.1.1)
      tabIndex={0}
      aria-label={label}
      className="relative overflow-x-auto rounded-[var(--radius-control)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
    >
      <Table className="min-w-max">{children}</Table>
    </section>
  );
}

/** The numbers of this month are being worked out again and may change. Words and an icon, not colour alone. */
export function PendingMark() {
  return (
    <Badge variant="warning" className="ms-2 gap-1 align-middle" data-pending="true">
      <Icon icon={Clock} name="Clock" className="size-3" />
      {t('reports.pending.label', 'Updating')}
      <span className="sr-only">
        {t('reports.pending.detail', 'Numbers for this month are being recalculated and may change.')}
      </span>
    </Badge>
  );
}

/** "Data as of" is null when nothing is computed yet: say so, in the place the line would be. */
export function NothingComputed() {
  return (
    <p
      className="mt-4 block text-[length:var(--text-xs)] text-[var(--color-muted)]"
      data-state="no-data-as-of"
    >
      {t('reports.noDataAsOf', 'Nothing is computed yet.')}
    </p>
  );
}

/** A short line of small print above a table: what the numbers are, or what they leave out. */
export function Note({ children, kind }: { children: ReactNode; kind: string }) {
  return (
    <p
      data-note={kind}
      className="mb-3 flex items-start gap-2 text-[length:var(--text-xs)] text-[var(--color-muted)]"
    >
      <Icon icon={Info} name="Info" className="mt-0.5 size-3.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}
