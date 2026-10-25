import type { SVGAttributes } from 'react';
import { cn } from '@/lib/utils';

const sizes = { sm: 16, default: 20, lg: 24 } as const;

export interface SpinnerProps extends Omit<SVGAttributes<SVGSVGElement>, 'size'> {
  size?: keyof typeof sizes;
}

export function Spinner({
  size = 'default',
  className,
  'aria-label': ariaLabel = 'Loading',
  ...props
}: SpinnerProps) {
  const px = sizes[size];
  return (
    <svg
      role="status"
      aria-label={ariaLabel}
      width={px}
      height={px}
      viewBox="0 0 24 24"
      fill="none"
      className={cn('animate-spin motion-reduce:animate-none', className)}
      {...props}
    >
      <circle cx="12" cy="12" r="9" stroke="var(--color-line)" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="var(--color-accent)" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}
