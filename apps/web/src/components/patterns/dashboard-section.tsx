import type { LucideIcon } from 'lucide-react';
import { ArrowUpRight } from 'lucide-react';
import { type HTMLAttributes, type ReactNode, useEffect, useState } from 'react';
import { Focusable } from 'react-aria-components';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipTrigger } from '@/components/ui/tooltip';
import { i18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

/* ---- relative time ---- */

function relativeLabel(then: Date, now: number): string {
  const seconds = Math.round((then.getTime() - now) / 1000);
  const abs = Math.abs(seconds);
  const rtf = new Intl.RelativeTimeFormat(i18n.locale || 'en', { numeric: 'auto' });
  if (abs < 45) return rtf.format(0, 'second');
  if (abs < 3600) return rtf.format(Math.round(seconds / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(seconds / 3600), 'hour');
  return rtf.format(Math.round(seconds / 86400), 'day');
}

export function DataAsOf({ value, className }: { value: Date | string; className?: string }) {
  const date = value instanceof Date ? value : new Date(value);
  const valid = !Number.isNaN(date.getTime());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);
  if (!valid) return null;
  const absolute = new Intl.DateTimeFormat(i18n.locale || 'en', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
  return (
    <TooltipTrigger>
      <Focusable>
        <time
          dateTime={date.toISOString()}
          className={cn('text-[length:var(--text-xs)] tabular-nums text-[var(--color-muted)]', className)}
        >
          {i18n._({
            id: 'dashboard.dataAsOf',
            message: 'Data as of {when}',
            values: { when: relativeLabel(date, now) },
          })}
          {/* the tooltip's text for screen readers, which do not reliably read the description of a time element */}
          <span className="sr-only"> ({absolute})</span>
        </time>
      </Focusable>
      <Tooltip>{absolute}</Tooltip>
    </TooltipTrigger>
  );
}

/* ---- DashboardSection ---- */

export interface DashboardSectionProps {
  title: string;
  subtitle?: string;
  action?: { label: string; onClick?: () => void; to?: string };
  dataAsOf?: Date | string;
  isRefreshing?: boolean;
  children: ReactNode;
  className?: string;
}

export function DashboardSection({
  title,
  subtitle,
  action,
  dataAsOf,
  isRefreshing,
  children,
  className,
}: DashboardSectionProps) {
  return (
    <section
      aria-busy={isRefreshing || undefined}
      className={cn(
        'rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-5',
        className,
      )}
    >
      <div className="mb-4 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="text-[length:var(--text-sm)] font-semibold text-[var(--color-ink)]">{title}</h2>
            {isRefreshing ? (
              <Spinner size="sm" aria-label={i18n._({ id: 'dashboard.refreshing', message: 'Refreshing' })} />
            ) : null}
          </div>
          {subtitle ? (
            <p className="mt-0.5 text-[length:var(--text-xs)] text-[var(--color-muted)]">{subtitle}</p>
          ) : null}
        </div>
        {action ? (
          action.to ? (
            <Link
              to={action.to}
              className="shrink-0 rounded-[var(--radius-control)] text-[length:var(--text-xs)] font-medium text-[var(--color-accent)] underline-offset-4 outline-none transition-colors duration-[var(--duration-fast)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
            >
              {action.label}
            </Link>
          ) : (
            <Button
              variant="link"
              size="sm"
              className="text-[length:var(--text-xs)]"
              onPress={action.onClick}
            >
              {action.label}
            </Button>
          )
        ) : null}
      </div>
      {children}
      {dataAsOf ? <DataAsOf value={dataAsOf} className="mt-4 block" /> : null}
    </section>
  );
}

/* ---- StatCard ---- */

export interface StatCardProps {
  icon: LucideIcon;
  iconName: string;
  label: string;
  value: number | string;
  trend?: string;
  variant?: 'default' | 'warning';
}

export function StatCard({ icon, iconName, label, value, trend, variant = 'default' }: StatCardProps) {
  return (
    <div className="flex flex-col gap-2 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4 transition-colors duration-[var(--duration-normal)] hover:border-[var(--color-control-border)]">
      <div className="flex items-center justify-between">
        <Icon
          icon={icon}
          name={iconName}
          className={cn(
            'size-4',
            variant === 'warning' ? 'text-[var(--color-warning)]' : 'text-[var(--color-muted)]',
          )}
        />
        {trend ? (
          <span className="flex items-center gap-0.5 text-[length:var(--text-xs)] font-medium text-[var(--color-success)]">
            <Icon icon={ArrowUpRight} name="ArrowUpRight" className="size-3" />
            {trend}
          </span>
        ) : null}
      </div>
      <div>
        <span className="text-[length:var(--text-2xl)] font-semibold tabular-nums text-[var(--color-ink)]">
          {value}
        </span>
        <p className="mt-0.5 text-[length:var(--text-xs)] text-[var(--color-muted)]">{label}</p>
      </div>
    </div>
  );
}

/* ---- DashboardGrid ---- */

export function DashboardGrid({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6', className)} {...props} />;
}
