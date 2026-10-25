import type { HTMLAttributes } from 'react';
import { forwardRef } from 'react';
import { cn } from '@/lib/utils';

export const EmptyState = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn('flex flex-col items-center gap-3 py-12 text-center', className)}
      {...props}
    />
  ),
);
EmptyState.displayName = 'EmptyState';

export const EmptyStateIcon = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      aria-hidden
      className={cn(
        'flex size-12 items-center justify-center rounded-[var(--radius-panel)] bg-[color-mix(in_srgb,var(--color-muted)_8%,transparent)] p-2.5 text-[var(--color-muted)] [&>svg]:size-full',
        className,
      )}
      {...props}
    />
  ),
);
EmptyStateIcon.displayName = 'EmptyStateIcon';

export const EmptyStateTitle = forwardRef<HTMLHeadingElement, HTMLAttributes<HTMLHeadingElement>>(
  ({ className, ...props }, ref) => (
    <h3 ref={ref} className={cn('text-lg font-semibold text-[var(--color-ink)]', className)} {...props} />
  ),
);
EmptyStateTitle.displayName = 'EmptyStateTitle';

export const EmptyStateDescription = forwardRef<HTMLParagraphElement, HTMLAttributes<HTMLParagraphElement>>(
  ({ className, ...props }, ref) => (
    <p ref={ref} className={cn('max-w-sm text-sm text-[var(--color-muted)]', className)} {...props} />
  ),
);
EmptyStateDescription.displayName = 'EmptyStateDescription';

export const EmptyStateAction = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => <div ref={ref} className={cn('mt-2', className)} {...props} />,
);
EmptyStateAction.displayName = 'EmptyStateAction';
