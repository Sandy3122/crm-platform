// Small pieces the Ads pages share (M16-07): the badges, the answer to a read that is refused, the search box and the
// scrolling region of a table. Nothing here fetches anything and nothing holds a visitor's value.
import { CircleCheck, Clock, PauseCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import { ApiError, isForbidden } from '@/api/errors';
import { ErrorState, LoadingState, NotPermittedState } from '@/components/patterns/states';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Field } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { RecordProblem } from '@/records/record-states';
import { t } from '@/records/t';
import type { WebsiteState } from './rules';
import { stateName } from './words';

export const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
/** The heading of a panel on the Ads and Website tracking pages. */
export const HEADING = 'text-[length:var(--text-base)] font-semibold text-[var(--color-ink)]';
export const PANEL =
  'rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4';

const BADGE: Record<
  WebsiteState,
  { variant: NonNullable<BadgeProps['variant']>; icon: typeof Clock; name: string }
> = {
  working: { variant: 'success', icon: CircleCheck, name: 'CircleCheck' },
  never_seen: { variant: 'secondary', icon: Clock, name: 'Clock' },
  paused: { variant: 'warning', icon: PauseCircle, name: 'PauseCircle' },
};

/** The state of a website in words with an icon: colour is never the only signal. */
export function StateBadge({ state }: { state: WebsiteState }) {
  const b = BADGE[state];
  return (
    <Badge variant={b.variant} data-website-state={state} className="gap-1 whitespace-nowrap">
      <Icon icon={b.icon} name={b.name} className="size-3.5" />
      {stateName(state)}
    </Badge>
  );
}

/**
 * A read that was refused or failed. A 403 says which right is missing in words (the API is the one place that decides);
 * anything else is the shared error with a retry.
 */
export function AdsProblem({
  error,
  onRetry,
  resource,
}: {
  error: unknown;
  onRetry: () => void;
  /** what the person may not see, in the sentence "You do not have access to {resource}" (default: ad tracking) */
  resource?: string;
}) {
  if (error instanceof ApiError && isForbidden(error)) {
    if (resource !== undefined) return <NotPermittedState resource={resource} />;
    return (
      <NotPermittedState
        resource={t('ads.thisPage', 'ad tracking')}
        description={t(
          'ads.notPermitted.who',
          'Only a role with the right to change the websites, the URL values, their mappings and the source rules can set this up. Ask your administrator to add it to your role.',
        )}
      />
    );
  }
  return <RecordProblem error={error} onRetry={onRetry} />;
}

interface QueryLike {
  status: 'pending' | 'error' | 'success';
  error: unknown;
  refetch: () => unknown;
}

/** The designed states of one read: loading, refused or failed, empty, and the content. */
export function QueryBody({
  query,
  isEmpty,
  empty,
  loading = 'card',
  rows = 3,
  resource,
  children,
}: {
  query: QueryLike;
  resource?: string;
  isEmpty: boolean;
  empty: ReactNode;
  loading?: 'card' | 'table';
  rows?: number;
  children: ReactNode;
}) {
  if (query.status === 'pending') return <LoadingState variant={loading} rows={rows} />;
  if (query.status === 'error') {
    return (
      <AdsProblem
        error={query.error}
        onRetry={() => void query.refetch()}
        {...(resource ? { resource } : {})}
      />
    );
  }
  return isEmpty ? empty : children;
}

/** A small error block for one section whose read failed while the rest of the page is fine. */
export function SectionProblem({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (error instanceof ApiError && isForbidden(error)) return <AdsProblem error={error} onRetry={onRetry} />;
  return (
    <ErrorState
      title={t('ads.section.error', 'We could not load this part')}
      description={t('ads.section.error.help', 'The rest of the page is fine. Try again in a moment.')}
      onRetry={onRetry}
    />
  );
}

/** The search box above a list of more than 20 rows. It filters in the browser; the text is never sent or kept. */
export function SearchBox({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Field label={label} value={value} onChange={onChange} type="search" className="max-w-sm">
      <Input autoComplete="off" spellCheck={false} />
    </Field>
  );
}

/**
 * A table that can scroll sideways on a narrow screen: a named region that takes keyboard focus, so a keyboard user can
 * scroll it (WCAG 2.1.1). The table inside carries no minimum width, so on a phone its cells wrap first.
 */
export function Region({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be keyboard-focusable (WCAG 2.1.1)
      tabIndex={0}
      aria-label={label}
      className="relative overflow-x-auto rounded-[var(--radius-control)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
    >
      {children}
    </section>
  );
}

/** "No match" line under a search box. */
export function NoMatch() {
  return (
    <p role="status" className={QUIET} data-state="no-match">
      {t('ads.search.none', 'Nothing matches your search.')}
    </p>
  );
}
