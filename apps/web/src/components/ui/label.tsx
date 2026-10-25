import { Label as AriaLabel, type LabelProps, Text, type TextProps } from 'react-aria-components';
import { cn } from '@/lib/utils';

export function Label({ className, ...props }: LabelProps) {
  return (
    <AriaLabel
      className={cn('text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]', className)}
      {...props}
    />
  );
}

export function FieldDescription({ className, ...props }: TextProps) {
  return (
    <Text
      slot="description"
      className={cn('text-[length:var(--text-sm)] text-[color:var(--color-muted)]', className)}
      {...props}
    />
  );
}
