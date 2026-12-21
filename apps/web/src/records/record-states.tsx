// The shared wrappers for record screens: they turn an API answer into the designed states (DESIGN_SYSTEM.md §5)
// so every record type behaves the same: loading (a skeleton in the final layout), error (words for the code, a
// retry and a copyable correlation id), forbidden (403), not found (404, one wording for unknown and not-yours),
// erased (410, no data) and merged (301: followed to the survivor, with a note). An empty list says what the place
// is for and offers the next action; the screen passes that in.
import { Eraser, GitMerge, SearchX } from 'lucide-react';
import type { ReactNode } from 'react';
import { useLocation } from 'react-router';
import { ApiError, problemMessage } from '@/api/errors';
import { ErrorState, LoadingState, NotPermittedState } from '@/components/patterns/states';
import {
  EmptyState,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
} from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icon';
import { msg } from '@/nav/labels';
import type { RecordRead } from './hooks';
import { outcomeOf } from './outcome';

interface QueryLike {
  status: 'pending' | 'error' | 'success';
  error: unknown;
  refetch: () => unknown;
}

/** What a failed read looks like. Also used on its own by screens that load several things. */
export function RecordProblem({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  switch (outcomeOf(error)) {
    case 'forbidden':
      return <NotPermittedState />;
    case 'ip_blocked':
      // not a permission and not worth a retry: the address is outside the workspace's list (M9-08)
      return (
        <ErrorState
          title={msg({ id: 'record.ipBlocked.title', message: 'This address is not allowed' })}
          description={error instanceof ApiError ? problemMessage(error) : undefined}
          correlationId={error instanceof ApiError ? (error.correlationId ?? undefined) : undefined}
        />
      );
    case 'second_factor':
      // the sign-in policy holds the session: the one "Confirm it's you" dialog asks, this only says what is waiting
      return (
        <ErrorState
          title={msg({ id: 'record.secondFactor.title', message: 'Confirm it is you to see this' })}
          description={error instanceof ApiError ? problemMessage(error) : undefined}
          correlationId={error instanceof ApiError ? (error.correlationId ?? undefined) : undefined}
          onRetry={onRetry}
        />
      );
    case 'not_found':
      // One wording for an unknown id and for another tenant's record: the answer is the same 404.
      return (
        <EmptyState data-state="not-found">
          <EmptyStateIcon>
            <Icon icon={SearchX} name="SearchX" />
          </EmptyStateIcon>
          <EmptyStateTitle>
            {msg({ id: 'record.notFound.title', message: 'We could not find this record' })}
          </EmptyStateTitle>
          <EmptyStateDescription>
            {msg({
              id: 'record.notFound.description',
              message: 'It may not exist, or you may not have access to it.',
            })}
          </EmptyStateDescription>
        </EmptyState>
      );
    case 'erased':
      return (
        <EmptyState data-state="erased">
          <EmptyStateIcon>
            <Icon icon={Eraser} name="Eraser" />
          </EmptyStateIcon>
          <EmptyStateTitle>
            {msg({ id: 'record.erased.title', message: 'This record was erased' })}
          </EmptyStateTitle>
          <EmptyStateDescription>
            {msg({
              id: 'record.erased.description',
              message: 'The information it held has been permanently removed.',
            })}
          </EmptyStateDescription>
        </EmptyState>
      );
    default:
      return (
        <ErrorState
          title={msg({ id: 'record.error.title', message: 'We could not load this' })}
          description={
            error instanceof ApiError
              ? problemMessage(error)
              : msg({
                  id: 'record.offline',
                  message: 'We could not reach the server. Check your connection and try again.',
                })
          }
          correlationId={error instanceof ApiError ? (error.correlationId ?? undefined) : undefined}
          onRetry={onRetry}
        />
      );
  }
}

/** Shown on the survivor after a merged record's address was opened (the navigation state carries only a flag). */
function MergedNote() {
  return (
    <p
      role="status"
      className="mx-6 mt-4 flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-2 text-[length:var(--text-sm)] text-[var(--color-ink)]"
    >
      <Icon icon={GitMerge} name="GitMerge" className="size-4 shrink-0 text-[var(--color-muted)]" />
      {msg({ id: 'record.merged.note', message: 'The record you opened was merged into this one.' })}
    </p>
  );
}

/** One record. `children` gets the record only once it has loaded and was not redirected. */
export function RecordDetail<T>({
  query,
  children,
}: {
  query: QueryLike & { data?: RecordRead<T> };
  children: (record: T) => ReactNode;
}) {
  const location = useLocation();
  const merged = (location.state as { merged?: unknown } | null)?.merged === true;
  if (query.status === 'pending') {
    return (
      <div className="p-6">
        <LoadingState variant="record" />
      </div>
    );
  }
  if (query.status === 'error' || !query.data) {
    return (
      <div className="p-6">
        <RecordProblem error={query.error} onRetry={() => void query.refetch()} />
      </div>
    );
  }
  if (query.data.survivorId) {
    // The address is being moved to the survivor: show the skeleton, not the survivor under the old address.
    return (
      <div className="p-6">
        <LoadingState variant="record" />
      </div>
    );
  }
  return (
    <>
      {merged ? <MergedNote /> : null}
      {children(query.data.record)}
    </>
  );
}

/** A list of records. `empty` is the designed empty state of this place (what it is for, and the next action). */
export function RecordList({
  query,
  isEmpty,
  empty,
  children,
  rows = 5,
  padded = true,
}: {
  query: QueryLike;
  isEmpty: boolean;
  empty: ReactNode;
  children: ReactNode;
  rows?: number;
  /** false when the list sits inside a page or section that already has its own padding (the real screens) */
  padded?: boolean;
}) {
  const wrap = (node: ReactNode) => (padded ? <div className="p-6">{node}</div> : node);
  if (query.status === 'pending') return wrap(<LoadingState variant="table" rows={rows} />);
  if (query.status === 'error') {
    return wrap(<RecordProblem error={query.error} onRetry={() => void query.refetch()} />);
  }
  return isEmpty ? wrap(empty) : children;
}
