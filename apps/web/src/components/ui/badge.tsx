import type { HTMLAttributes } from 'react';
import { forwardRef } from 'react';
import { cn } from '@/lib/utils';

const variants = {
  default: 'bg-[var(--color-accent)] text-[var(--color-on-accent)]',
  secondary:
    'bg-[color-mix(in_srgb,var(--color-muted)_12%,transparent)] text-[var(--color-muted)] ring-1 ring-inset ring-[color-mix(in_srgb,var(--color-muted)_20%,transparent)]',
  outline: 'ring-1 ring-inset ring-[var(--color-line)] text-[var(--color-ink)]',
  success:
    'bg-[color-mix(in_srgb,var(--color-success)_12%,transparent)] text-[var(--color-success)] ring-1 ring-inset ring-[color-mix(in_srgb,var(--color-success)_25%,transparent)]',
  warning:
    'bg-[color-mix(in_srgb,var(--color-warning)_12%,transparent)] text-[var(--color-warning)] ring-1 ring-inset ring-[color-mix(in_srgb,var(--color-warning)_25%,transparent)]',
  danger:
    'bg-[color-mix(in_srgb,var(--color-danger)_12%,transparent)] text-[var(--color-danger)] ring-1 ring-inset ring-[color-mix(in_srgb,var(--color-danger)_25%,transparent)]',
} as const;

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: keyof typeof variants;
}

export const Badge = forwardRef<HTMLSpanElement, BadgeProps>(
  ({ className, variant = 'default', ...props }, ref) => (
    <span
      ref={ref}
      className={cn(
        'inline-flex items-center rounded-[var(--radius-full)] px-2 py-0.5 text-xs font-medium',
        variants[variant],
        className,
      )}
      {...props}
    />
  ),
);
Badge.displayName = 'Badge';
