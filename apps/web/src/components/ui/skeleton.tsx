import type { HTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

export function Skeleton({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      aria-hidden
      className={cn(
        'animate-pulse rounded-[var(--radius-control)] bg-[var(--color-line)] motion-reduce:animate-none',
        className,
      )}
      {...props}
    />
  );
}
