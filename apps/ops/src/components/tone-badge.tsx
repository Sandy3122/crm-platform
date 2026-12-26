// The console's badge: the staff UI's Badge, with the success tone's text a little darker (mixed with the ink token) so it
// keeps 4.5:1 on its own tinted background over the canvas (4.41:1 before). Same props; tokens only.

import type { ComponentProps } from 'react';
import { Badge as BaseBadge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

export function Badge({ variant, className, ...props }: ComponentProps<typeof BaseBadge>) {
  return (
    <BaseBadge
      variant={variant}
      className={cn(
        variant === 'success' && 'text-[color:color-mix(in_srgb,var(--color-success)_85%,var(--color-ink))]',
        className,
      )}
      {...props}
    />
  );
}
