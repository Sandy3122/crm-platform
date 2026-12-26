import { i18n } from '@lingui/core';
import {
  AlertTriangle,
  Ban,
  Check,
  Clock,
  Copy,
  FlaskConical,
  Headset,
  Lock,
  type LucideProps,
  RefreshCw,
  ScanEye,
  WifiOff,
  Wrench,
} from 'lucide-react';
import type { ComponentType } from 'react';
import { type ReactNode, useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  EmptyState,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
} from '@/components/ui/empty-state';
import { Icon } from '@/components/ui/icon';
import { Skeleton } from '@/components/ui/skeleton';
import { maintenanceWords, suspendedWords } from '@/lib/standing-words';
import { cn } from '@/lib/utils';

/** Translate through the Lingui runtime; the English message is the fallback until catalogues are extracted. */
const t = (id: string, message: string, values?: Record<string, unknown>) => i18n._(id, values, { message });

/* ------------------------------------------------------------------ */
/* 1. LoadingState                                                     */
/* ------------------------------------------------------------------ */

export interface LoadingStateProps {
  variant: 'table' | 'card' | 'record' | 'list' | 'form';
  rows?: number;
  className?: string;
}

function range(n: number) {
  return Array.from({ length: Math.max(0, n) }, (_, i) => i);
}

export function LoadingState({ variant, rows = 5, className }: LoadingStateProps) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-live="polite"
      className={cn('w-full', className)}
      data-state="loading"
      data-variant={variant}
    >
      <span className="sr-only">{t('states.loading', 'Loading')}</span>
      {variant === 'table' && (
        <div className="overflow-hidden rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)]">
          <div className="flex gap-4 border-b border-[var(--color-line)] px-4 py-3">
            <Skeleton className="h-4 w-1/4" />
            <Skeleton className="h-4 w-1/6" />
            <Skeleton className="h-4 w-1/5" />
            <Skeleton className="ms-auto h-4 w-16" />
          </div>
          {range(rows).map((i) => (
            <div
              key={i}
              className="flex items-center gap-4 border-b border-[var(--color-line)] px-4 py-3 last:border-b-0"
            >
              <Skeleton className="h-4 w-1/4" />
              <Skeleton className="h-4 w-1/6" />
              <Skeleton className="h-4 w-1/5" />
              <Skeleton className="ms-auto h-5 w-16 rounded-[var(--radius-full)]" />
            </div>
          ))}
        </div>
      )}
      {variant === 'card' && (
        <div className="grid gap-4 [grid-template-columns:repeat(auto-fill,minmax(16rem,1fr))]">
          {range(rows > 5 ? rows : 6).map((i) => (
            <div
              key={i}
              className="flex flex-col gap-3 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
            >
              <Skeleton className="h-4 w-1/2" />
              <Skeleton className="h-8 w-2/3" />
              <Skeleton className="h-3 w-full" />
              <Skeleton className="h-3 w-4/5" />
            </div>
          ))}
        </div>
      )}
      {variant === 'record' && (
        <div className="flex flex-col gap-6">
          <div className="flex items-center gap-4">
            <Skeleton className="size-14 rounded-[var(--radius-full)]" />
            <div className="flex flex-1 flex-col gap-2">
              <Skeleton className="h-6 w-1/3" />
              <Skeleton className="h-4 w-1/4" />
            </div>
            <Skeleton className="h-9 w-24" />
          </div>
          <div className="grid gap-6 md:grid-cols-2">
            {[0, 1].map((col) => (
              <div
                key={col}
                className="flex flex-col gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
              >
                {range(4).map((i) => (
                  <div key={i} className="flex flex-col gap-1.5">
                    <Skeleton className="h-3 w-24" />
                    <Skeleton className="h-4 w-3/4" />
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
      {variant === 'list' && (
        <ul className="flex flex-col divide-y divide-[var(--color-line)] rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)]">
          {range(rows).map((i) => (
            <li key={i} className="flex items-center gap-3 px-4 py-3">
              <Skeleton className="size-9 shrink-0 rounded-[var(--radius-full)]" />
              <div className="flex flex-1 flex-col gap-2">
                <Skeleton className="h-4 w-1/3" />
                <Skeleton className="h-3 w-2/3" />
              </div>
            </li>
          ))}
        </ul>
      )}
      {variant === 'form' && (
        <div className="flex max-w-xl flex-col gap-5">
          {range(rows > 5 ? rows : 4).map((i) => (
            <div key={i} className="flex flex-col gap-2">
              <Skeleton className="h-3 w-28" />
              <Skeleton className="h-9 w-full" />
            </div>
          ))}
          <Skeleton className="h-9 w-28" />
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Copyable reference (shared by ErrorState)                           */
/* ------------------------------------------------------------------ */

function CopyReference({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      // Clipboard unavailable: the reference stays visible and selectable.
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-center gap-2 text-sm text-[var(--color-muted)]">
      <span>{t('states.error.reference', 'Reference')}</span>
      <code className="rounded-[var(--radius-control)] bg-[var(--color-canvas)] px-1.5 py-0.5 font-mono text-[var(--color-ink)] select-all">
        {value}
      </code>
      <Button variant="ghost" size="sm" onPress={copy}>
        <Icon icon={copied ? Check : Copy} name={copied ? 'Check' : 'Copy'} className="size-4" />
        {copied ? t('states.error.copied', 'Copied') : t('states.error.copy', 'Copy reference')}
      </Button>
      <span role="status" className="sr-only">
        {copied ? t('states.error.copied.announce', 'Reference copied') : ''}
      </span>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 2. ErrorState                                                       */
/* ------------------------------------------------------------------ */

export interface ErrorStateProps {
  title?: string;
  description?: string;
  correlationId?: string;
  onRetry?: () => void;
  /** the retry button is shown but not yet usable (a rate limit that has not passed) */
  retryDisabled?: boolean;
  variant?: 'inline' | 'full-page';
  className?: string;
}

export function ErrorState({
  title,
  description,
  correlationId,
  onRetry,
  retryDisabled = false,
  variant = 'inline',
  className,
}: ErrorStateProps) {
  return (
    <div
      role="alert"
      data-state="error"
      className={cn(
        'flex flex-col items-center gap-4 text-center',
        variant === 'full-page'
          ? 'min-h-[50svh] justify-center p-8'
          : 'rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-6',
        className,
      )}
    >
      <div className="flex size-12 items-center justify-center rounded-[var(--radius-panel)] bg-[color-mix(in_srgb,var(--color-danger)_10%,transparent)]">
        <Icon icon={AlertTriangle} name="AlertTriangle" className="size-6 text-[var(--color-danger)]" />
      </div>
      <div className="max-w-md">
        <h2 className="text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)]">
          {title ?? t('states.error.title', 'Something went wrong')}
        </h2>
        {description && <p className="mt-1 text-sm text-[var(--color-muted)]">{description}</p>}
      </div>
      {onRetry && (
        <Button variant="outline" onPress={onRetry} isDisabled={retryDisabled}>
          <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
          {t('states.error.retry', 'Try again')}
        </Button>
      )}
      {correlationId && <CopyReference value={correlationId} />}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 3. NotPermittedState                                                */
/* ------------------------------------------------------------------ */

export interface NotPermittedStateProps {
  resource?: string;
  /** who can do it and how to get the right, when the shared words are too general */
  description?: string;
  className?: string;
}

export function NotPermittedState({ resource, description, className }: NotPermittedStateProps) {
  return (
    <EmptyState className={className} data-state="not-permitted">
      <EmptyStateIcon>
        <Icon icon={Lock} name="Lock" />
      </EmptyStateIcon>
      <EmptyStateTitle>
        {resource
          ? t('states.notPermitted.titleResource', 'You do not have access to {resource}', { resource })
          : t('states.notPermitted.title', 'You do not have access to this')}
      </EmptyStateTitle>
      <EmptyStateDescription>
        {description ??
          t('states.notPermitted.description', 'Ask your administrator to change your role if you need it.')}
      </EmptyStateDescription>
    </EmptyState>
  );
}

/* ------------------------------------------------------------------ */
/* 5. ExternallyOwnedField                                             */
/* ------------------------------------------------------------------ */

export interface ExternallyOwnedFieldProps {
  label: string;
  value: ReactNode;
  reason: string;
  source?: string;
  className?: string;
}

export function ExternallyOwnedField({ label, value, reason, source, className }: ExternallyOwnedFieldProps) {
  return (
    <div data-state="externally-owned" className={cn('flex flex-col gap-1', className)}>
      <dl className="contents">
        <dt className="text-xs font-medium text-[var(--color-muted)]">{label}</dt>
        <dd className="flex min-h-9 items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] px-3 text-[length:var(--text-base)] text-[var(--color-ink)]">
          <Icon icon={Lock} name="Lock" className="size-3.5 shrink-0 text-[var(--color-muted)]" />
          <span className="min-w-0 flex-1 break-words">{value}</span>
          {source && <Badge variant="secondary">{source}</Badge>}
        </dd>
      </dl>
      <p className="text-xs text-[var(--color-muted)]">{reason}</p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 6. OmittedFieldGuard                                                */
/* ------------------------------------------------------------------ */

/**
 * Renders nothing when the API omitted the field (undefined). null and empty
 * string are real values and are passed through to the caller.
 */
export function OmittedFieldGuard<T>({
  value,
  children,
}: {
  value: T | undefined;
  children: (v: T) => ReactNode;
}): ReactNode {
  if (value === undefined) return null;
  return children(value);
}

/* ------------------------------------------------------------------ */
/* Banner shell                                                        */
/* ------------------------------------------------------------------ */

/** `platform`: a message from the platform team (M17-22), neutral surface with the accent edge, never read as a warning. */
export type Tone = 'warning' | 'danger' | 'info' | 'platform';

export function Banner({
  tone,
  icon,
  iconName,
  role,
  className,
  children,
  state,
}: {
  tone: Tone;
  icon: ComponentType<LucideProps>;
  iconName: string;
  /** left out when the banner sits under a live region of its own (the platform notices) */
  role?: 'status' | 'alert' | undefined;
  className?: string;
  children: ReactNode;
  state: string;
}) {
  const toneClass = {
    warning:
      'border-[var(--color-warning)] bg-[color-mix(in_srgb,var(--color-warning)_10%,var(--color-surface))]',
    danger:
      'border-[var(--color-danger)] bg-[color-mix(in_srgb,var(--color-danger)_10%,var(--color-surface))]',
    info: 'border-[var(--color-info)] bg-[color-mix(in_srgb,var(--color-info)_10%,var(--color-surface))]',
    platform:
      'border-[var(--color-line)] border-s-4 border-s-[var(--color-accent)] bg-[var(--color-surface)]',
  }[tone];
  const iconClass = {
    warning: 'text-[var(--color-warning)]',
    danger: 'text-[var(--color-danger)]',
    info: 'text-[var(--color-info)]',
    platform: 'text-[var(--color-accent)]',
  }[tone];
  return (
    <div
      role={role}
      data-state={state}
      className={cn(
        'flex items-start gap-3 border-b px-4 py-2.5 text-sm text-[var(--color-ink)]',
        toneClass,
        className,
      )}
    >
      <Icon icon={icon} name={iconName} className={cn('mt-0.5 size-4 shrink-0', iconClass)} />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 7. OfflineBanner                                                    */
/* ------------------------------------------------------------------ */

function useOnline(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    setOnline(navigator.onLine);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);
  return online;
}

export function OfflineBanner({ className }: { className?: string }) {
  const online = useOnline();
  if (online) return null;
  return (
    <Banner
      tone="warning"
      icon={WifiOff}
      iconName="WifiOff"
      role="alert"
      state="offline"
      className={cn('sticky top-0 z-40', className)}
    >
      <p className="font-medium">{t('states.offline.title', 'Connection lost')}</p>
      <p className="text-[var(--color-muted)]">
        {t(
          'states.offline.description',
          'You can still read what is on screen. Changes are not saved or sent until the connection returns.',
        )}
      </p>
    </Banner>
  );
}

/* ------------------------------------------------------------------ */
/* 8. SuspendedTenantBanner                                            */
/* ------------------------------------------------------------------ */

/** Persistent and calm, so role="status" (not alert): the words carry the meaning, the colour and icon back them up. */
export function SuspendedTenantBanner({ className }: { className?: string }) {
  return (
    <Banner tone="warning" icon={Ban} iconName="Ban" role="status" state="suspended" className={className}>
      <p>{suspendedWords()}</p>
    </Banner>
  );
}

export function MaintenanceBanner({ className }: { className?: string }) {
  return (
    <Banner
      tone="info"
      icon={Wrench}
      iconName="Wrench"
      role="status"
      state="maintenance"
      className={className}
    >
      <p>{maintenanceWords()}</p>
    </Banner>
  );
}

/** A partner's sandbox (M12-19): on every page, so nobody takes it for a clinic. */
export function SandboxBanner({ className }: { className?: string }) {
  return (
    <Banner
      tone="info"
      icon={FlaskConical}
      iconName="FlaskConical"
      role="status"
      state="sandbox"
      className={className}
    >
      <p>
        {t(
          'states.sandbox.description',
          'This is a sandbox with made-up records. WhatsApp, Facebook and Unite cannot be connected here. Do not enter real patient details.',
        )}
      </p>
    </Banner>
  );
}

/**
 * "14:30 GMT+4" (or "27 Dec, 14:30 GMT+4" when the end is not today): when the operator's session ends, with its zone,
 * in the active language. Empty if unreadable.
 */
function untilWords(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const lang = i18n.locale || 'en';
  const day = new Intl.DateTimeFormat(lang, { year: 'numeric', month: '2-digit', day: '2-digit' });
  const today = day.format(d) === day.format(now);
  return new Intl.DateTimeFormat(lang, {
    ...(today ? {} : { day: 'numeric', month: 'short' }),
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  }).format(d);
}

/**
 * M17-16/17: a read-only session of one of the platform's operators. `support`: a support access this business approved;
 * `look`: a founder look. Shown on every page of that window, above the content; it never goes away while the session
 * lasts. It is deliberately NOT a business Banner: a solid bar in the operator console's own colours (ink for a founder
 * look, accent for a support view), its own label and icon, so nobody takes it for a message from the business. The
 * shell mounts the live region before this content, so a screen reader announces it when it appears.
 */
export function OperatorViewBanner({
  kind,
  expiresAt,
  className,
}: {
  kind: 'support' | 'look';
  expiresAt?: string;
  className?: string;
}) {
  const until = expiresAt ? untilWords(expiresAt) : '';
  const look = kind === 'look';
  return (
    <div
      data-state={`operator-${kind}`}
      className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-1 border-b-4 px-4 py-2 text-[length:var(--text-sm)]',
        look
          ? 'border-[color:var(--color-accent)] bg-[var(--color-ink)] text-[color:var(--color-canvas)]'
          : 'border-[color:var(--color-ink)] bg-[var(--color-accent)] text-[color:var(--color-on-accent)]',
        className,
      )}
    >
      <Icon icon={look ? ScanEye : Headset} name={look ? 'ScanEye' : 'Headset'} className="size-4 shrink-0" />
      <span className="rounded-[var(--radius-control)] border border-current px-1.5 text-[length:var(--text-xs)] font-semibold">
        {t('states.operatorView.label', 'Operator console')}
      </span>
      <strong className="font-semibold">
        {look
          ? t('states.operatorView.look.title', 'Founder look')
          : t('states.operatorView.support.title', 'Support view')}
      </strong>
      <span>
        {t(
          'states.operatorView.description',
          'Read only. Nothing can be changed, sent or downloaded from this window, and it closes when the access ends.',
        )}
      </span>
      {until ? (
        <span className="ms-auto font-medium tabular-nums">
          {t('states.operatorView.until', 'Until')} <bdi>{until}</bdi>
        </span>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 9. VersionConflict                                                  */
/* ------------------------------------------------------------------ */

export interface VersionConflictProps {
  onReload: () => void;
  onDismiss?: () => void;
  className?: string;
}

export function VersionConflict({ onReload, onDismiss, className }: VersionConflictProps) {
  return (
    <Banner
      tone="warning"
      icon={AlertTriangle}
      iconName="AlertTriangle"
      role="alert"
      state="version-conflict"
      className={cn('rounded-[var(--radius-panel)] border', className)}
    >
      <p className="font-medium">{t('states.conflict.title', 'Someone else changed this record')}</p>
      <p className="text-[var(--color-muted)]">
        {t(
          'states.conflict.description',
          'Reload to see the latest version. Your unsaved edits are not applied.',
        )}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" onPress={onReload}>
          <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
          {t('states.conflict.reload', 'Reload record')}
        </Button>
        {onDismiss && (
          <Button size="sm" variant="ghost" onPress={onDismiss}>
            {t('states.conflict.dismiss', 'Keep editing')}
          </Button>
        )}
      </div>
    </Banner>
  );
}

/* ------------------------------------------------------------------ */
/* 10. PendingSyncState                                                */
/* ------------------------------------------------------------------ */

export function PendingSyncState({ target, className }: { target?: string; className?: string }) {
  return (
    <Badge variant="warning" role="status" data-state="pending-sync" className={cn('gap-1.5', className)}>
      <Icon icon={Clock} name="Clock" className="size-3.5" />
      {target
        ? t('states.pendingSync.target', 'Saved, waiting for {target}', { target })
        : t('states.pendingSync.label', 'Saved, waiting for sync')}
    </Badge>
  );
}
