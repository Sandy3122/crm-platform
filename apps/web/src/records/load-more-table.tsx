// LoadMoreTable: a record list as a table, loaded in steps. It wraps DataTable (components/patterns) around
// useCursorList (hooks.ts), so every list screen has the same table, the same "Load more" and the same words.
//
// How a list screen uses it (see screens/contact/list.tsx, the pattern the other record types copy):
//   const list = useCursorList({ key: ['<resource>', 'list'], fetcher: (cursor) => api().GET(...) });
//   <RecordList query={list} isEmpty={list.rows.length === 0} empty={<EmptyPlace .../>} padded={false}>
//     <LoadMoreTable label={...} list={list} columns={columns} getRowId={(r) => r.id} rowHref={(r) => recordPath(...)} />
//   </RecordList>
// RecordList draws loading, error, not permitted and the empty state; this draws the rows and the footer.
//
// - Every row has a real <Link> (use <RowLink to=...> in the cell that names the record): DataTable rows are not
//   links. The row itself also opens the record on Enter or click (`rowHref`), so keyboard users get a tab stop on
//   the row (arrow keys move between rows) and one on its link.
// - Client-side sort only: the API has no sort or search, so a column sort orders the rows loaded so far, not the
//   whole list. Do not present it as a full sort. No search box until the API has one (never search text in a URL).
// - No total: the API pages by cursor and gives no count. The footer says "20 loaded" (a polite live region, so a
//   screen reader hears it grow) and shows "Load more" while a next page exists. Columns should be defined with
//   useMemo or outside the component so the table does not rebuild on each render.
// - `filters` is a slot for a screen's own filter controls (ids or categories only, never search text).
import type { ReactNode } from 'react';
import { Link, type LinkProps, useNavigate } from 'react-router';
import { ApiError, problemMessage } from '@/api/errors';
import { type ColumnDef, DataTable } from '@/components/patterns/data-table';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { num, t } from './t';

/** What LoadMoreTable and RelatedList need from useCursorList. */
export interface LoadMoreList<T> {
  rows: T[];
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  error: unknown;
  fetchNextPage: () => unknown;
}

/**
 * "20 loaded", the "Load more" button with its loading state, and a "could not load more" alert with a retry.
 * `showCount` is false for a list the API does not page: the count only means something where more can come.
 */
export function LoadMoreFooter<T>({
  list,
  showCount = true,
}: {
  list: LoadMoreList<T>;
  showCount?: boolean;
}) {
  const failed = list.isFetchNextPageError;
  if (!showCount && !failed && !list.hasNextPage) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 pt-3">
      {showCount ? (
        <p aria-live="polite" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
          {t('records.loadedCount', '{count} loaded', { count: num(list.rows.length) })}
        </p>
      ) : null}
      {failed ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {list.error instanceof ApiError
            ? problemMessage(list.error)
            : t('records.loadMoreFailed', 'We could not load more. Check your connection and try again.')}
        </p>
      ) : null}
      {list.hasNextPage ? (
        <Button
          variant="outline"
          isPending={list.isFetchingNextPage}
          onPress={() => void list.fetchNextPage()}
        >
          {list.isFetchingNextPage ? <Spinner size="sm" decorative /> : null}
          {failed ? t('records.loadMoreRetry', 'Try loading more again') : t('records.loadMore', 'Load more')}
        </Button>
      ) : null}
    </div>
  );
}

/** The link that names a record in a table cell or list row. A real anchor, so it opens in a new tab too. */
export function RowLink({ className, onClick, ...props }: LinkProps) {
  return (
    <Link
      {...props}
      // the row also navigates on click: stop the click here so one click opens the record once
      onClick={(e) => {
        e.stopPropagation();
        onClick?.(e);
      }}
      className={cn(
        'rounded-[var(--radius-control)] font-medium text-[var(--color-accent)] underline-offset-4 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]',
        className,
      )}
    />
  );
}

export function LoadMoreTable<T>({
  label,
  list,
  columns,
  getRowId,
  rowHref,
  filters,
  density = 'compact',
  selectable = false,
  onSelectionChange,
  bulkActions,
}: {
  /** the table's accessible name, for example `contacts.list.table` "Contacts" */
  label: string;
  list: LoadMoreList<T>;
  columns: ColumnDef<T>[];
  getRowId: (row: T) => string;
  /** where Enter or a click on the row goes: the record's detail path (nav/paths.ts `recordPath`) */
  rowHref: (row: T) => string;
  filters?: ReactNode;
  /** record lists are compact by default (UI1-06); a list that needs air can ask for `comfortable` */
  density?: 'comfortable' | 'compact';
  /** row checkboxes and the "N selected" bar (UI1-10); the selection is by row id, so it survives "Load more" */
  selectable?: boolean;
  onSelectionChange?: (rows: T[]) => void;
  /** the actions in the "N selected" bar */
  bulkActions?: ReactNode;
}) {
  const navigate = useNavigate();
  const count = Math.max(list.rows.length, 1);
  return (
    <div className="flex flex-col">
      <DataTable
        aria-label={label}
        columns={columns}
        data={list.rows}
        getRowId={(row) => getRowId(row)}
        filters={filters}
        onRowClick={(row) => void navigate(rowHref(row))}
        // one page that holds every loaded row: the table's own paging and "1-40 of 40" footer would hide rows
        // and show a total nobody has
        pagination={{ pageIndex: 0, pageSize: count, total: list.rows.length, onPageChange: () => {} }}
        showPagination={false}
        maxBodyHeight="65svh"
        density={density}
        enableRowSelection={selectable}
        {...(onSelectionChange ? { onSelectionChange } : {})}
        {...(bulkActions != null ? { bulkActions } : {})}
      />
      <LoadMoreFooter list={list} />
    </div>
  );
}
