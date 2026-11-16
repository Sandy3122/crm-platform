import type { HTMLAttributes, ImgHTMLAttributes } from 'react';
import { forwardRef } from 'react';
import { cn } from '@/lib/utils';

const sizes = {
  sm: 'size-6',
  default: 'size-8',
  lg: 'size-10',
} as const;

export interface AvatarProps extends HTMLAttributes<HTMLSpanElement> {
  size?: keyof typeof sizes;
}

export const Avatar = forwardRef<HTMLSpanElement, AvatarProps>(
  ({ className, size = 'default', ...props }, ref) => (
    <span
      ref={ref}
      className={cn(
        'relative inline-flex shrink-0 overflow-hidden rounded-[var(--radius-full)]',
        sizes[size],
        className,
      )}
      {...props}
    />
  ),
);
Avatar.displayName = 'Avatar';

export const AvatarImage = forwardRef<HTMLImageElement, ImgHTMLAttributes<HTMLImageElement>>(
  ({ className, alt = '', ...props }, ref) => (
    <img
      ref={ref}
      alt={alt}
      loading="lazy"
      decoding="async"
      className={cn('size-full object-cover', className)}
      {...props}
    />
  ),
);
AvatarImage.displayName = 'AvatarImage';

export const AvatarFallback = forwardRef<HTMLSpanElement, HTMLAttributes<HTMLSpanElement>>(
  ({ className, ...props }, ref) => (
    <span
      ref={ref}
      className={cn(
        'flex size-full items-center justify-center bg-[color-mix(in_srgb,var(--color-muted)_20%,transparent)] text-sm text-[var(--color-ink)]',
        className,
      )}
      {...props}
    />
  ),
);
AvatarFallback.displayName = 'AvatarFallback';
