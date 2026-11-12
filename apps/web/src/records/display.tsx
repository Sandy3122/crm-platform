// Small display helpers shared by the record screens (detail pages and tab screens). One look for all five types.
//
// - FieldList: a labelled `<dl>`. A field whose value is `undefined` was OMITTED by the API (the caller may not
//   read it): it is skipped entirely, no label, no blank, no 0, no "hidden" (PADR-036; the OmittedFieldGuard rule
//   of components/patterns/states.tsx). `null` is a real value ("nothing recorded") and shows `emptyText`.
//   Pass `record.field` straight in: never `record.field ?? ''`, which would turn "omitted" into "blank".
// - ListHeader: the h1 of a list screen.
// - StatusBadge: one mapping from the API's status words (outcome open/won/lost, task state, company status) to a
//   badge variant AND words, so colour is never the only signal. One weight rule: the usual state (open, a
//   primary phone) is an outline, so only a result (won, lost, done) or a change (cancelled) takes colour.
// - EmptyPlace: the designed empty state of a place (what it is for, what to do next).
// - RelatedList: a record's tab (the Deals of a Contact, the Contacts of a Company): rows inside a section, each a
//   link to the related record's own screen, with "Load more" when the list has a next page. It draws the loading,
//   error and not-permitted states through RecordList; the screen passes the empty state in.
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { RecordSection } from '@/components/patterns/record-page';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import {
  EmptyState,
  EmptyStateAction,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
} from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils';
import { LoadMoreFooter, type LoadMoreList } from './load-more-table';
import { RecordList } from './record-states';
import { t } from './t';

/* ---- FieldList ---- */

export interface Field {
  /** stable key, not shown */
  key: string;
  /** the visible label, already translated */
  label: string;
  /** undefined = omitted by the API (nothing is drawn); null = recorded as empty */
  value: ReactNode | null | undefined;
}

export function FieldList({
  fields,
  emptyText,
  className,
}: {
  fields: Field[];
  /** shown for a `null` value; default "Not recorded" */
  emptyText?: string;
  className?: string;
}) {
  const shown = fields.filter((f) => f.value !== undefined);
  if (shown.length === 0) return null;
  return (
    <dl className={cn('grid gap-x-8 gap-y-4 sm:grid-cols-2', className)}>
      {shown.map((f) => (
        <div key={f.key} className="flex min-w-0 flex-col gap-0.5">
          <dt className="text-[length:var(--text-xs)] text-[var(--color-muted)]">{f.label}</dt>
          <dd className="break-words text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
            {f.value === null || f.value === '' ? (
              <span className="font-normal text-[var(--color-muted)]">
                {emptyText ?? t('records.notRecorded', 'Not recorded')}
              </span>
            ) : (
              f.value
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/* ---- ListHeader ---- */

/** The heading of a list screen: always drawn, also when the list is empty or refused, so the page has its h1. */
export function ListHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  /** the list's primary action, for example "New contact" */
  actions?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">{title}</h1>
        {description ? (
          <p className="mt-0.5 text-[length:var(--text-sm)] text-[var(--color-muted)]">{description}</p>
        ) : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

/* ---- StatusBadge ---- */

type Variant = NonNullable<BadgeProps['variant']>;

/** The API's status words and how they look. Text always shows; the variant only adds colour. */
const STATUS: Record<string, { variant: Variant; id: string; message: string }> = {
  open: { variant: 'outline', id: 'status.open', message: 'Open' },
  won: { variant: 'success', id: 'status.won', message: 'Won' },
  lost: { variant: 'danger', id: 'status.lost', message: 'Lost' },
  done: { variant: 'success', id: 'status.done', message: 'Done' },
  cancelled: { variant: 'secondary', id: 'status.cancelled', message: 'Cancelled' },
  active: { variant: 'success', id: 'status.active', message: 'Active' },
  archived: { variant: 'secondary', id: 'status.archived', message: 'Archived' },
};

export function statusVariant(status: string): Variant {
  return STATUS[status]?.variant ?? 'secondary';
}

/** The words of a status, as StatusBadge shows them (for a link name that holds the badge text). */
export function statusWord(status: string): string {
  const known = STATUS[status];
  return known ? t(known.id, known.message) : status;
}

/** `status` is an API status word; an unknown one shows as it is (it is a code, never personal data). */
export function StatusBadge({ status }: { status: string }) {
  const known = STATUS[status];
  return <Badge variant={known?.variant ?? 'secondary'}>{known ? t(known.id, known.message) : status}</Badge>;
}

/* ---- EmptyPlace ---- */

export function EmptyPlace({
  icon,
  iconName,
  title,
  description,
  action,
}: {
  icon?: LucideIcon;
  iconName?: string;
  title: string;
  description: string;
  /** the next step, for example a "Clear filters" button */
  action?: ReactNode;
}) {
  return (
    <EmptyState data-state="empty">
      {icon ? (
        <EmptyStateIcon>
          <Icon icon={icon} name={iconName ?? 'EmptyState'} />
        </EmptyStateIcon>
      ) : null}
      <EmptyStateTitle>{title}</EmptyStateTitle>
      <EmptyStateDescription>{description}</EmptyStateDescription>
      {action ? <EmptyStateAction>{action}</EmptyStateAction> : null}
    </EmptyState>
  );
}

/* ---- RelatedList ---- */

export function RelatedList<T>({
  title,
  description,
  list,
  rowKey,
  to,
  primary,
  secondary,
  trailing,
  linkName,
  paged = true,
  empty,
  action,
  rowAction,
}: {
  /** the section heading, usually the tab's own word from entityLabel() */
  title: string;
  description?: string;
  /** the result of useCursorList (also fine for a list the API does not page) */
  list: LoadMoreList<T> & { status: 'pending' | 'error' | 'success'; refetch: () => unknown };
  rowKey: (row: T) => string;
  /** the related record's own screen: nav/paths.ts `recordPath(entity, id)` */
  to: (row: T) => string;
  /** the row's main text: only what the row carries (ids-only rows show their dates, stage, amount; never invent a name) */
  primary: (row: T) => ReactNode;
  secondary?: (row: T) => ReactNode;
  /** at the end of the row, for example a StatusBadge */
  trailing?: (row: T) => ReactNode;
  /** the link's accessible name when the visible words alone do not tell the rows apart (see link-name.ts) */
  linkName?: (row: T) => string;
  /** false for a list the API does not page: no "N loaded" (the count only means something where more can come) */
  paged?: boolean;
  empty: ReactNode;
  /** the section's own action beside its heading, for example "New lead" */
  action?: ReactNode;
  /** a button after each row, beside the link (never inside it), for example "Unlink" */
  rowAction?: (row: T) => ReactNode;
}) {
  return (
    <RecordSection title={title} description={description} action={action}>
      <RecordList query={list} isEmpty={list.rows.length === 0} empty={empty} padded={false}>
        <ul className="flex flex-col divide-y divide-[var(--color-line)]">
          {list.rows.map((row) => (
            <li key={rowKey(row)} className={rowAction ? 'flex items-center gap-2' : undefined}>
              <Link
                to={to(row)}
                aria-label={linkName?.(row)}
                // -mx-2 px-2: the hover area reaches 8px past the text, so the text lines up with the heading
                className={cn(
                  '-mx-2 flex items-center justify-between gap-3 rounded-[var(--radius-control)] px-2 py-3 outline-none hover:bg-[var(--color-canvas)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[color:var(--color-focus)]',
                  rowAction && 'min-w-0 flex-1',
                )}
              >
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate text-[length:var(--text-sm)] font-medium text-[var(--color-accent)]">
                    {primary(row)}
                  </span>
                  {secondary ? (
                    <span className="truncate text-[length:var(--text-xs)] text-[var(--color-muted)]">
                      {secondary(row)}
                    </span>
                  ) : null}
                </span>
                {trailing ? <span className="shrink-0">{trailing(row)}</span> : null}
              </Link>
              {rowAction ? rowAction(row) : null}
            </li>
          ))}
        </ul>
        <LoadMoreFooter list={list} showCount={paged} />
      </RecordList>
    </RecordSection>
  );
}
