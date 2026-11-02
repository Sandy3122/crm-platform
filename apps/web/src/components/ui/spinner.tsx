import type { SVGAttributes } from 'react';
import { cn } from '@/lib/utils';

const sizes = { sm: 16, default: 20, lg: 24 } as const;

export interface SpinnerProps extends Omit<SVGAttributes<SVGSVGElement>, 'size'> {
  size?: keyof typeof sizes;
  /** 'current' draws in the text colour, for use on a coloured button */
  tone?: 'accent' | 'current';
  /** inside a control that already announces its busy state (a pending Button): hidden from assistive tech */
  decorative?: boolean;
}

export function Spinner({
  size = 'default',
  className,
  'aria-label': ariaLabel = 'Loading',
  tone = 'accent',
  decorative = false,
  ...props
}: SpinnerProps) {
  const px = sizes[size];
  return (
    <svg
      role={decorative ? undefined : 'status'}
      aria-label={decorative ? undefined : ariaLabel}
      aria-hidden={decorative || undefined}
      width={px}
      height={px}
      viewBox="0 0 24 24"
      fill="none"
      className={cn('animate-spin motion-reduce:animate-none', className)}
      {...props}
    >
      <circle
        cx="12"
        cy="12"
        r="9"
        stroke={tone === 'current' ? 'currentColor' : 'var(--color-line)'}
        strokeOpacity={tone === 'current' ? 0.3 : 1}
        strokeWidth="3"
      />
      <path
        d="M21 12a9 9 0 0 0-9-9"
        stroke={tone === 'current' ? 'currentColor' : 'var(--color-accent)'}
        strokeWidth="3"
        strokeLinecap="round"
      />
    </svg>
  );
}
