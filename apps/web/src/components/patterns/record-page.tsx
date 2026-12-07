import type { LucideIcon } from 'lucide-react';
import { ChevronRight } from 'lucide-react';
import type { CSSProperties, HTMLAttributes, ReactNode, Ref } from 'react';
import { Link } from 'react-router';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Icon } from '@/components/ui/icon';
import { i18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

export type BadgeVariant = NonNullable<BadgeProps['variant']>;

export interface RecordBreadcrumb {
  label: string;
  to?: string;
}

export interface RecordMeta {
  label: string;
  value: string;
}

/* ---- RecordPage ---- */

export function RecordPage({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex flex-col gap-6 p-6', className)} {...props} />;
}

export function RecordBreadcrumbs({ items }: { items: RecordBreadcrumb[] }) {
  return (
    <nav aria-label={i18n._({ id: 'record.breadcrumbs', message: 'Breadcrumb' })}>
      <ol className="flex flex-wrap items-center gap-1 text-[length:var(--text-sm)]">
        {items.map((item, index) => {
          const last = index === items.length - 1;
          return (
            <li key={`${item.to ?? ''}|${item.label}`} className="flex items-center gap-1">
              {item.to && !last ? (
                <Link
                  to={item.to}
                  className="rounded-[var(--radius-control)] text-[var(--color-muted)] outline-none transition-colors duration-[var(--duration-fast)] hover:text-[var(--color-ink)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
                >
                  {item.label}
                </Link>
              ) : (
                <span
                  aria-current={last ? 'page' : undefined}
                  className={last ? 'text-[var(--color-ink)]' : 'text-[var(--color-muted)]'}
                >
                  {item.label}
                </span>
              )}
              {!last && (
                <Icon icon={ChevronRight} name="ChevronRight" className="size-4 text-[var(--color-muted)]" />
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/* ---- RecordHeader ---- */

export interface RecordHeaderProps {
  title: string;
  subtitle?: string;
  status?: { label: string; variant: BadgeVariant };
  /** `color` must be a design-token reference, e.g. `var(--color-success)`. Defaults to the accent. */
  avatar?: { initials: string; color?: string };
  actions?: ReactNode;
  breadcrumbs?: RecordBreadcrumb[];
  meta?: RecordMeta[];
  className?: string;
}

export function RecordHeader({
  title,
  subtitle,
  status,
  avatar,
  actions,
  breadcrumbs,
  meta,
  className,
}: RecordHeaderProps) {
  const avatarStyle = avatar?.color ? ({ '--avatar-color': avatar.color } as CSSProperties) : undefined;
  return (
    <header className={cn('flex flex-col gap-4', className)}>
      {breadcrumbs && breadcrumbs.length > 0 ? <RecordBreadcrumbs items={breadcrumbs} /> : null}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 items-center gap-4">
          {avatar ? (
            <span
              aria-hidden
              style={avatarStyle}
              className="flex size-12 shrink-0 items-center justify-center rounded-[var(--radius-full)] bg-[color-mix(in_srgb,var(--avatar-color,var(--color-accent))_14%,transparent)] text-[length:var(--text-lg)] font-semibold text-[var(--avatar-color,var(--color-accent))] ring-1 ring-inset ring-[color-mix(in_srgb,var(--avatar-color,var(--color-accent))_25%,transparent)]"
            >
              {avatar.initials}
            </span>
          ) : null}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="min-w-0 text-balance break-words text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">
                {title}
              </h1>
              {status ? <Badge variant={status.variant}>{status.label}</Badge> : null}
            </div>
            {subtitle ? (
              <p className="mt-0.5 text-[length:var(--text-sm)] text-[var(--color-muted)]">{subtitle}</p>
            ) : null}
          </div>
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      {meta && meta.length > 0 ? (
        <dl className="flex flex-wrap gap-x-8 gap-y-3 border-t border-[var(--color-line)] pt-4">
          {meta.map((item) => (
            <div key={item.label} className="flex flex-col gap-0.5">
              <dt className="text-[length:var(--text-xs)] text-[var(--color-muted)]">{item.label}</dt>
              <dd className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
                {item.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </header>
  );
}

/* ---- RecordBody ---- */

export interface RecordBodyProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  children: ReactNode;
  sidebar?: ReactNode;
}

/** Main column (wider) plus optional sidebar (narrower); one column below the lg breakpoint. */
export function RecordBody({ children, sidebar, className, ...props }: RecordBodyProps) {
  return (
    <div
      className={cn(
        'grid gap-6',
        sidebar ? 'lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]' : 'grid-cols-1',
        className,
      )}
      {...props}
    >
      <div className="flex min-w-0 flex-col gap-6">{children}</div>
      {sidebar ? (
        <aside
          aria-label={i18n._({ id: 'record.sidebar', message: 'Related information' })}
          className="flex min-w-0 flex-col gap-6"
        >
          {sidebar}
        </aside>
      ) : null}
    </div>
  );
}

/* ---- RecordSection ---- */

export interface RecordSectionProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  title: string;
  description?: string;
  action?: ReactNode;
  /**
   * Put a 16 px gap between the items inside the section. A section that holds one block (a table, a list, a
   * definition list) leaves this off; a section that stacks a field, a note, a list and a button turns it on, so each
   * item is spaced by the section and not by a margin it has to remember.
   */
  stacked?: boolean;
  /** lets a screen move focus to this section's heading, for example after the action that opened a dialog */
  headingRef?: Ref<HTMLHeadingElement>;
}

export function RecordSection({
  title,
  description,
  action,
  stacked = false,
  headingRef,
  className,
  children,
  ...props
}: RecordSectionProps) {
  return (
    <section
      className={cn(
        'rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-5',
        className,
      )}
      {...props}
    >
      <div className="mb-4 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2
            ref={headingRef}
            tabIndex={headingRef ? -1 : undefined}
            // a heading that takes focus after an action keeps the global focus ring, so the reader sees where they are
            className="text-[length:var(--text-sm)] font-semibold text-[var(--color-ink)]"
          >
            {title}
          </h2>
          {description ? (
            <p className="mt-0.5 text-[length:var(--text-xs)] text-[var(--color-muted)]">{description}</p>
          ) : null}
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
      {stacked ? <div className="flex flex-col gap-4">{children}</div> : children}
    </section>
  );
}

/* ---- Timeline ---- */

export type TimelineEntryType = 'default' | 'success' | 'warning' | 'danger';

export interface TimelineEntry {
  id: string;
  icon: LucideIcon;
  /** Lucide icon name, used for the RTL flip list. */
  iconName?: string;
  actor: string;
  description: string;
  timestamp: Date | string;
  type?: TimelineEntryType;
}

const typeTone: Record<TimelineEntryType, string> = {
  default:
    'bg-[color-mix(in_srgb,var(--color-muted)_12%,transparent)] text-[var(--color-muted)] ring-[color-mix(in_srgb,var(--color-muted)_20%,transparent)]',
  success:
    'bg-[color-mix(in_srgb,var(--color-success)_12%,transparent)] text-[var(--color-success)] ring-[color-mix(in_srgb,var(--color-success)_25%,transparent)]',
  warning:
    'bg-[color-mix(in_srgb,var(--color-warning)_12%,transparent)] text-[var(--color-warning)] ring-[color-mix(in_srgb,var(--color-warning)_25%,transparent)]',
  danger:
    'bg-[color-mix(in_srgb,var(--color-danger)_12%,transparent)] text-[var(--color-danger)] ring-[color-mix(in_srgb,var(--color-danger)_25%,transparent)]',
};

function formatTimestamp(value: Date | string): { text: string; iso: string } {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return { text: '', iso: '' };
  return {
    text: new Intl.DateTimeFormat(i18n.locale || 'en', { dateStyle: 'medium', timeStyle: 'short' }).format(
      date,
    ),
    iso: date.toISOString(),
  };
}

export interface RecordTimelineEntryProps extends Omit<TimelineEntry, 'id'> {
  isLast?: boolean;
}

export function RecordTimelineEntry({
  icon,
  iconName = 'timeline-icon',
  actor,
  description,
  timestamp,
  type = 'default',
  isLast = false,
}: RecordTimelineEntryProps) {
  const { text, iso } = formatTimestamp(timestamp);
  return (
    <li className="group relative flex gap-3 pb-5 last:pb-0">
      {!isLast && (
        <span
          aria-hidden
          className="absolute inset-y-7 start-3.5 w-px -translate-x-1/2 bg-[var(--color-line)] rtl:translate-x-1/2"
        />
      )}
      <span
        aria-hidden
        className={cn(
          'relative z-[1] flex size-7 shrink-0 items-center justify-center rounded-[var(--radius-full)] ring-1 ring-inset transition-colors duration-[var(--duration-normal)]',
          typeTone[type],
        )}
      >
        <Icon icon={icon} name={iconName} className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1 rounded-[var(--radius-control)] transition-colors duration-[var(--duration-fast)]">
        <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
          <span className="font-medium">{actor}</span>{' '}
          <span className="text-[var(--color-muted)]">{description}</span>
        </p>
        {text ? (
          <time
            dateTime={iso}
            className="mt-0.5 block text-[length:var(--text-xs)] tabular-nums text-[var(--color-muted)]"
          >
            {text}
          </time>
        ) : null}
      </div>
    </li>
  );
}

export interface RecordTimelineProps {
  entries: TimelineEntry[];
  /** Shown when there are no entries (designed empty state). */
  emptyLabel?: string;
  className?: string;
}

export function RecordTimeline({ entries, emptyLabel, className }: RecordTimelineProps) {
  if (entries.length === 0) {
    return (
      <p className="py-6 text-center text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {emptyLabel ?? i18n._({ id: 'record.timeline.empty', message: 'No activity yet.' })}
      </p>
    );
  }
  return (
    <ol className={cn('flex flex-col', className)}>
      {entries.map(({ id, ...entry }, index) => (
        <RecordTimelineEntry key={id} isLast={index === entries.length - 1} {...entry} />
      ))}
    </ol>
  );
}
