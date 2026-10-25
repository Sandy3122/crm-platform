import type { HTMLAttributes } from 'react';
import { forwardRef } from 'react';
import { cn } from '@/lib/utils';

export const Kbd = forwardRef<HTMLElement, HTMLAttributes<HTMLElement>>(({ className, ...props }, ref) => (
  <kbd
    ref={ref}
    className={cn(
      'rounded-[4px] border border-[var(--color-line)] bg-[var(--color-canvas)] px-1.5 py-0.5 font-mono text-xs text-[var(--color-muted)]',
      className,
    )}
    {...props}
  />
));
Kbd.displayName = 'Kbd';
