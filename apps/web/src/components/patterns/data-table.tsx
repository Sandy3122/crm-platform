import { i18n } from '@lingui/core';
import {
  type Column,
  type ColumnDef,
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  type PaginationState,
  type Row,
  type RowSelectionState,
  type SortingState,
  type Table as TanstackTable,
  useReactTable,
  type VisibilityState,
} from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  Columns3,
  type LucideIcon,
} from 'lucide-react';
import { type KeyboardEvent, type ReactNode, useCallback, useMemo, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from '@/components/ui/dropdown-menu';
import {
  EmptyState,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
} from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icon';
import { Select, SelectItem } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';

/** Translate through the Lingui runtime; the English message is the fallback until catalogues are extracted. */
const t = (id: string, message: string, values?: Record<string, unknown>) => i18n._(id, values, { message });

declare module '@tanstack/react-table' {
  interface ColumnMeta<TData, TValue> {
    /** Numbers align to the end (DESIGN_SYSTEM.md §3). */
    align?: 'start' | 'end';
    /** Translated label used in the column-visibility menu when the header is not a plain string. */
    label?: string;
    /** The column is not drawn below the `sm` breakpoint (640px), so a phone keeps the columns that matter. */
    hideBelowSm?: boolean;
  }
}

export const PAGE_SIZE_OPTIONS = [10, 25, 50, 100] as const;
const ROW_HEIGHT = 44; // matches --row-height of the comfortable density
const COMPACT_ROW_HEIGHT = 36; // the compact density (UI1-06): still well above the 24px target size of WCAG 2.2 AA
const SELECT_COLUMN_ID = 'select';

/* ------------------------------------------------------------------ */
/* Column helpers                                                      */
/* ------------------------------------------------------------------ */

export type { ColumnDef };
export { createColumnHelper };

/** Checkbox column for single and bulk selection. Added automatically by DataTable when enableRowSelection. */
export function createSelectionColumn<TData>(): ColumnDef<TData> {
  return {
    id: SELECT_COLUMN_ID,
    enableSorting: false,
    enableHiding: false,
    size: 40,
    header: ({ table }) => (
      <Checkbox
        aria-label={t('dataTable.selectAll', 'Select all rows on this page')}
        isSelected={table.getIsAllPageRowsSelected()}
        isIndeterminate={table.getIsSomePageRowsSelected()}
        onChange={(value) => table.toggleAllPageRowsSelected(value)}
      />
    ),
    cell: ({ row }) => (
      <Checkbox
        aria-label={t('dataTable.selectRow', 'Select row')}
        isSelected={row.getIsSelected()}
        isDisabled={!row.getCanSelect()}
        onChange={(value) => row.toggleSelected(value)}
      />
    ),
  };
}

function columnLabel<TData>(column: Column<TData, unknown>): string {
  const header = column.columnDef.header;
  return column.columnDef.meta?.label ?? (typeof header === 'string' ? header : column.id);
}

/* ------------------------------------------------------------------ */
/* Toolbar                                                             */
/* ------------------------------------------------------------------ */

export interface DataTableToolbarProps<TData> {
  table: TanstackTable<TData>;
  /** Filter controls; the caller builds them from the field catalogue. */
  filters?: ReactNode;
  /** Rendered only while rows are selected. Pass only for holders of the bulk permission. */
  bulkActions?: ReactNode;
  enableColumnVisibility?: boolean;
  selectedCount: number;
}

export function DataTableToolbar<TData>({
  table,
  filters,
  bulkActions,
  enableColumnVisibility,
  selectedCount,
}: DataTableToolbarProps<TData>) {
  const hideable = table.getAllLeafColumns().filter((c) => c.getCanHide());
  const visibleKeys = new Set(hideable.filter((c) => c.getIsVisible()).map((c) => c.id));

  return (
    <div className="flex flex-col gap-2">
      {filters || enableColumnVisibility ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">{filters}</div>
          {enableColumnVisibility ? (
            <DropdownMenu>
              <Button variant="outline" size="sm">
                <Icon icon={Columns3} name="Columns3" className="size-4" />
                {t('dataTable.columns', 'Columns')}
              </Button>
              <DropdownMenuContent
                aria-label={t('dataTable.chooseColumns', 'Choose columns')}
                placement="bottom end"
                selectionMode="multiple"
                selectedKeys={visibleKeys}
                onSelectionChange={(keys) => {
                  const next = keys === 'all' ? new Set(hideable.map((c) => c.id)) : new Set(keys);
                  // Keep at least one hideable column visible so the table never collapses to nothing.
                  if (next.size === 0) return;
                  for (const column of hideable) column.toggleVisibility(next.has(column.id));
                }}
              >
                {hideable.map((column) => (
                  <DropdownMenuItem key={column.id} id={column.id} textValue={columnLabel(column)}>
                    {columnLabel(column)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      ) : null}
      {/* Polite live region stays mounted so screen readers hear the selection count change. */}
      <section aria-label={t('dataTable.bulkActions', 'Bulk actions')} aria-live="polite">
        {selectedCount > 0 ? (
          <div className="flex items-center gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-2 shadow-[var(--shadow-button)]">
            <Badge>{t('dataTable.selectedCount', '{count} selected', { count: selectedCount })}</Badge>
            {bulkActions != null ? <div className="flex items-center gap-2">{bulkActions}</div> : null}
            <Button variant="ghost" size="sm" className="ms-auto" onPress={() => table.resetRowSelection()}>
              {t('dataTable.clearSelection', 'Clear selection')}
            </Button>
          </div>
        ) : null}
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Pagination                                                          */
/* ------------------------------------------------------------------ */

export interface DataTablePaginationProps {
  pageIndex: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
  onPageSizeChange?: (size: number) => void;
  pageSizeOptions?: readonly number[];
}

export function DataTablePagination({
  pageIndex,
  pageSize,
  total,
  onPageChange,
  onPageSizeChange,
  pageSizeOptions = PAGE_SIZE_OPTIONS,
}: DataTablePaginationProps) {
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : pageIndex * pageSize + 1;
  const to = Math.min(total, (pageIndex + 1) * pageSize);
  const nf = new Intl.NumberFormat(i18n.locale || undefined);

  return (
    <nav
      aria-label={t('dataTable.pagination', 'Pagination')}
      className="flex flex-wrap items-center justify-between gap-3 text-[length:var(--text-sm)] text-[var(--color-muted)]"
    >
      <p aria-live="polite">
        {t('dataTable.range', '{from}–{to} of {total}', {
          from: nf.format(from),
          to: nf.format(to),
          total: nf.format(total),
        })}
      </p>
      <div className="flex items-center gap-3">
        {onPageSizeChange ? (
          <div className="flex items-center gap-2">
            <span aria-hidden>{t('dataTable.rowsPerPage', 'Rows per page')}</span>
            <Select
              aria-label={t('dataTable.rowsPerPage', 'Rows per page')}
              className="w-24"
              selectedKey={String(pageSize)}
              onSelectionChange={(key) => onPageSizeChange(Number(key))}
            >
              {pageSizeOptions.map((size) => (
                <SelectItem key={size} id={String(size)} textValue={String(size)}>
                  {nf.format(size)}
                </SelectItem>
              ))}
            </Select>
          </div>
        ) : null}
        <span>
          {t('dataTable.pageOf', 'Page {page} of {count}', { page: pageIndex + 1, count: pageCount })}
        </span>
        <div className="flex items-center gap-1">
          <Button
            variant="outline"
            size="icon"
            aria-label={t('dataTable.previousPage', 'Previous page')}
            isDisabled={pageIndex <= 0}
            onPress={() => onPageChange(pageIndex - 1)}
          >
            <Icon icon={ChevronLeft} name="ChevronLeft" className="size-4" />
          </Button>
          <Button
            variant="outline"
            size="icon"
            aria-label={t('dataTable.nextPage', 'Next page')}
            isDisabled={pageIndex >= pageCount - 1}
            onPress={() => onPageChange(pageIndex + 1)}
          >
            <Icon icon={ChevronRight} name="ChevronRight" className="size-4" />
          </Button>
        </div>
      </div>
    </nav>
  );
}

/* ------------------------------------------------------------------ */
/* DataTable                                                           */
/* ------------------------------------------------------------------ */

export interface DataTableProps<TData> {
  columns: ColumnDef<TData>[];
  data: TData[];
  /** Name read by screen readers. */
  'aria-label': string;
  isLoading?: boolean;
  emptyState?: { icon: LucideIcon; title: string; description: string; action?: ReactNode };
  onRowClick?: (row: TData) => void;
  enableRowSelection?: boolean;
  enableColumnVisibility?: boolean;
  bulkActions?: ReactNode;
  filters?: ReactNode;
  /** Initial page size (client-side paging). */
  pageSize?: number;
  /** Server-side paging: `data` is then the current page and `total` the full count. */
  pagination?: {
    pageIndex: number;
    pageSize: number;
    total: number;
    onPageChange: (page: number) => void;
    onPageSizeChange?: (size: number) => void;
  };
  /**
   * Set false for a list that is loaded in steps ("Load more"): the footer would show "1-40 of 40", a total the
   * caller does not have. The caller then says how many rows are loaded itself (records/load-more-table.tsx).
   */
  showPagination?: boolean;
  /** Stable row id (an ID, never personal data) so selection survives re-sorting and refetching. */
  getRowId?: (row: TData, index: number) => string;
  onSelectionChange?: (rows: TData[]) => void;
  className?: string;
  /** Height of the scrolling body; rows are virtualised inside it. */
  maxBodyHeight?: string;
  /** Row height: lists use `compact` (UI1-06); the default stays comfortable. */
  density?: 'comfortable' | 'compact';
}

const OVERSCAN = 8;

export function DataTable<TData>({
  columns,
  data,
  'aria-label': ariaLabel,
  isLoading = false,
  emptyState,
  onRowClick,
  enableRowSelection = false,
  enableColumnVisibility = false,
  bulkActions,
  filters,
  pageSize: initialPageSize = 25,
  pagination,
  showPagination = true,
  getRowId,
  onSelectionChange,
  className,
  maxBodyHeight = '70svh',
  density = 'comfortable',
}: DataTableProps<TData>) {
  const rowHeight = density === 'compact' ? COMPACT_ROW_HEIGHT : ROW_HEIGHT;
  const [sorting, setSorting] = useState<SortingState>([]);
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({});
  const [clientPagination, setClientPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: initialPageSize,
  });
  const manual = pagination != null;
  const pageState: PaginationState = manual
    ? { pageIndex: pagination.pageIndex, pageSize: pagination.pageSize }
    : clientPagination;

  const allColumns = useMemo(
    () => (enableRowSelection ? [createSelectionColumn<TData>(), ...columns] : columns),
    [columns, enableRowSelection],
  );

  const table = useReactTable({
    data,
    columns: allColumns,
    state: { sorting, rowSelection, columnVisibility, pagination: pageState },
    getRowId,
    enableRowSelection,
    onSortingChange: setSorting,
    onRowSelectionChange: (updater) => {
      setRowSelection((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        return next;
      });
    },
    onColumnVisibilityChange: setColumnVisibility,
    onPaginationChange: setClientPagination,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    ...(manual
      ? { manualPagination: true, pageCount: Math.max(1, Math.ceil(pagination.total / pagination.pageSize)) }
      : { getPaginationRowModel: getPaginationRowModel(), autoResetPageIndex: true }),
  });

  const rows = table.getRowModel().rows;
  const selectedRows = table.getSelectedRowModel().rows;
  const selectedCount = selectedRows.length;
  const leafColumns = table.getVisibleLeafColumns();

  // Report the selection to the parent without effects: called from the handler below.
  const selectionKey = useRef('');
  const key = Object.keys(rowSelection).join('|');
  if (onSelectionChange && selectionKey.current !== key) {
    selectionKey.current = key;
    queueMicrotask(() => onSelectionChange(selectedRows.map((r) => r.original)));
  }

  /* Virtual rows: spacer rows keep a real <table> (screen-reader table semantics, sticky header). */
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: OVERSCAN,
  });
  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();
  const padStart = virtualItems.length > 0 ? (virtualItems[0]?.start ?? 0) : 0;
  const padEnd = virtualItems.length > 0 ? totalSize - (virtualItems[virtualItems.length - 1]?.end ?? 0) : 0;

  /* Keyboard: one tab stop for the rows (roving), Arrow/Home/End move, Enter opens, Space selects. */
  const [activeIndex, setActiveIndex] = useState(0);
  const focusRow = useCallback(
    (index: number) => {
      const clamped = Math.max(0, Math.min(rows.length - 1, index));
      setActiveIndex(clamped);
      virtualizer.scrollToIndex(clamped);
      requestAnimationFrame(() => {
        scrollRef.current?.querySelector<HTMLElement>(`[data-row-index="${clamped}"]`)?.focus();
      });
    },
    [rows.length, virtualizer],
  );

  const onRowKeyDown = (event: KeyboardEvent<HTMLTableRowElement>, row: Row<TData>, index: number) => {
    if (event.target !== event.currentTarget) return; // keys inside cells (checkbox, links) keep their meaning
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        focusRow(index + 1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        focusRow(index - 1);
        break;
      case 'Home':
        event.preventDefault();
        focusRow(0);
        break;
      case 'End':
        event.preventDefault();
        focusRow(rows.length - 1);
        break;
      case 'PageDown':
        event.preventDefault();
        focusRow(index + 10);
        break;
      case 'PageUp':
        event.preventDefault();
        focusRow(index - 10);
        break;
      case 'Enter':
        if (onRowClick) {
          event.preventDefault();
          onRowClick(row.original);
        }
        break;
      case ' ':
        if (enableRowSelection && row.getCanSelect()) {
          event.preventDefault();
          row.toggleSelected();
        }
        break;
    }
  };

  const total = manual ? pagination.total : data.length;
  const showEmpty = !isLoading && rows.length === 0;
  const skeletonRows = Math.min(pageState.pageSize, 8);

  return (
    <div className={cn('flex flex-col gap-3', className)}>
      <DataTableToolbar
        table={table}
        filters={filters}
        bulkActions={bulkActions}
        enableColumnVisibility={enableColumnVisibility}
        selectedCount={selectedCount}
      />

      <div
        className="overflow-hidden rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] shadow-[var(--shadow-button)]"
        aria-busy={isLoading}
      >
        {isLoading ? (
          <span role="status" className="sr-only">
            {t('dataTable.loading', 'Loading')}
          </span>
        ) : null}
        {showEmpty && emptyState ? (
          <EmptyState>
            <EmptyStateIcon>
              <Icon icon={emptyState.icon} name="EmptyState" />
            </EmptyStateIcon>
            <EmptyStateTitle>{emptyState.title}</EmptyStateTitle>
            <EmptyStateDescription>{emptyState.description}</EmptyStateDescription>
            {emptyState.action}
          </EmptyState>
        ) : (
          <div
            ref={scrollRef}
            data-density={density}
            className="overflow-auto"
            style={{ maxBlockSize: maxBodyHeight }}
          >
            <Table
              aria-label={ariaLabel}
              aria-rowcount={total + 1}
              className="border-separate border-spacing-0"
            >
              <TableHeader>
                {table.getHeaderGroups().map((group) => (
                  <TableRow key={group.id} className="hover:bg-transparent">
                    {group.headers.map((header) => {
                      const column = header.column;
                      const sorted = column.getIsSorted();
                      const end = column.columnDef.meta?.align === 'end';
                      const canSort = column.getCanSort();
                      const content = header.isPlaceholder
                        ? null
                        : flexRender(column.columnDef.header, header.getContext());
                      return (
                        <TableHead
                          key={header.id}
                          scope="col"
                          aria-sort={
                            sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : undefined
                          }
                          className={cn(
                            // tighter side padding on a phone, so a few columns fit the screen whatever width the text takes there
                            'sticky top-0 z-10 bg-[var(--color-surface)] px-2 whitespace-nowrap sm:px-3',
                            density === 'compact' && 'h-9',
                            end && 'text-end',
                            column.columnDef.meta?.hideBelowSm && 'hidden sm:table-cell',
                          )}
                          style={
                            column.id === SELECT_COLUMN_ID ? { inlineSize: column.getSize() } : undefined
                          }
                        >
                          {canSort && !isLoading ? (
                            <button
                              type="button"
                              onClick={column.getToggleSortingHandler()}
                              className={cn(
                                'group/sort -mx-1 inline-flex items-center gap-1 rounded-[var(--radius-control)] px-1 py-0.5 font-medium outline-none transition-colors duration-[var(--duration-fast)] hover:text-[var(--color-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]',
                                sorted && 'text-[var(--color-ink)]',
                              )}
                            >
                              {content}
                              <Icon
                                icon={
                                  sorted === 'asc' ? ArrowUp : sorted === 'desc' ? ArrowDown : ChevronsUpDown
                                }
                                name={
                                  sorted === 'asc'
                                    ? 'ArrowUp'
                                    : sorted === 'desc'
                                      ? 'ArrowDown'
                                      : 'ChevronsUpDown'
                                }
                                className={cn(
                                  'size-3.5',
                                  !sorted && 'opacity-50 group-hover/sort:opacity-100',
                                )}
                              />
                              <span className="sr-only">
                                {sorted === 'asc'
                                  ? t('dataTable.sortedAsc', 'sorted ascending, activate to sort descending')
                                  : sorted === 'desc'
                                    ? t(
                                        'dataTable.sortedDesc',
                                        'sorted descending, activate to clear sorting',
                                      )
                                    : t('dataTable.sortNone', 'not sorted, activate to sort ascending')}
                              </span>
                            </button>
                          ) : (
                            content
                          )}
                        </TableHead>
                      );
                    })}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  Array.from({ length: skeletonRows }, (_, r) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows
                    <TableRow key={r} style={{ blockSize: rowHeight }}>
                      {leafColumns.map((column) => (
                        <TableCell key={column.id}>
                          <Skeleton className={cn('h-4', column.id === SELECT_COLUMN_ID ? 'w-4' : 'w-3/4')} />
                        </TableCell>
                      ))}
                    </TableRow>
                  ))
                ) : (
                  <>
                    {padStart > 0 ? (
                      <tr aria-hidden style={{ blockSize: padStart }}>
                        <td colSpan={leafColumns.length} />
                      </tr>
                    ) : null}
                    {virtualItems.map((item) => {
                      const row = rows[item.index];
                      if (!row) return null;
                      const selected = row.getIsSelected();
                      return (
                        <TableRow
                          key={row.id}
                          data-row-index={item.index}
                          data-selected={selected || undefined}
                          aria-rowindex={pageState.pageIndex * pageState.pageSize + item.index + 2}
                          tabIndex={item.index === Math.min(activeIndex, rows.length - 1) ? 0 : -1}
                          onFocus={(e) => {
                            if (e.target === e.currentTarget) setActiveIndex(item.index);
                          }}
                          onKeyDown={(e) => onRowKeyDown(e, row, item.index)}
                          onClick={onRowClick ? () => onRowClick(row.original) : undefined}
                          style={{ blockSize: rowHeight }}
                          className={cn(
                            'outline-none transition-colors duration-[var(--duration-fast)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[color:var(--color-focus)]',
                            onRowClick && 'cursor-pointer',
                            selected &&
                              'bg-[color-mix(in_srgb,var(--color-accent)_8%,transparent)] hover:bg-[color-mix(in_srgb,var(--color-accent)_12%,transparent)]',
                          )}
                        >
                          {row.getVisibleCells().map((cell) => {
                            const isSelect = cell.column.id === SELECT_COLUMN_ID;
                            return (
                              <TableCell
                                key={cell.id}
                                className={cn(
                                  'truncate px-2 sm:px-3',
                                  cell.column.columnDef.meta?.align === 'end' && 'text-end tabular-nums',
                                  cell.column.columnDef.meta?.hideBelowSm && 'hidden sm:table-cell',
                                )}
                                onClick={isSelect ? (e) => e.stopPropagation() : undefined}
                              >
                                {flexRender(cell.column.columnDef.cell, cell.getContext())}
                              </TableCell>
                            );
                          })}
                        </TableRow>
                      );
                    })}
                    {padEnd > 0 ? (
                      <tr aria-hidden style={{ blockSize: padEnd }}>
                        <td colSpan={leafColumns.length} />
                      </tr>
                    ) : null}
                  </>
                )}
              </TableBody>
            </Table>
          </div>
        )}
      </div>

      {showPagination && !isLoading && total > 0 ? (
        <DataTablePagination
          pageIndex={pageState.pageIndex}
          pageSize={pageState.pageSize}
          total={total}
          pageSizeOptions={PAGE_SIZE_OPTIONS}
          onPageChange={(page) => (manual ? pagination.onPageChange(page) : table.setPageIndex(page))}
          onPageSizeChange={
            manual
              ? pagination.onPageSizeChange
              : (size) => setClientPagination({ pageIndex: 0, pageSize: size })
          }
        />
      ) : null}
    </div>
  );
}
