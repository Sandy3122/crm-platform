import { ChevronDown } from 'lucide-react';
import type { DetailsHTMLAttributes, ReactNode } from 'react';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils';

/**
 * One item that opens and closes: the native `<details>` and `<summary>`, so the browser keeps the keyboard path (Tab to the
 * summary, Enter or Space to toggle) and the open state. The chevron sits at the inline end and turns when open, so it reads
 * the same in left-to-right and right-to-left.
 */
export function Disclosure({
  summary,
  children,
  className,
  ...props
}: Omit<DetailsHTMLAttributes<HTMLDetailsElement>, 'children'> & {
  summary: ReactNode;
  children: ReactNode;
}) {
  return (
    <details
      className={cn(
        'group rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-surface)] transition-colors duration-[var(--duration-fast)] open:border-[var(--color-control-border)]',
        className,
      )}
      {...props}
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-[var(--radius-control)] p-3 text-[length:var(--text-sm)] font-medium text-[var(--color-ink)] outline-none transition-colors duration-[var(--duration-fast)] marker:content-none hover:bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)] group-open:rounded-b-none [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 wrap-anywhere">{summary}</span>
        <Icon
          icon={ChevronDown}
          name="ChevronDown"
          className="size-4 shrink-0 text-[var(--color-muted)] transition-transform duration-[var(--duration-fast)] group-open:rotate-180"
        />
      </summary>
      {children}
    </details>
  );
}
