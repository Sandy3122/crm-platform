import { Separator as AriaSeparator } from 'react-aria-components';
import { cn } from '@/lib/utils';

interface SeparatorProps {
  orientation?: 'horizontal' | 'vertical';
  className?: string;
}

function Separator({ orientation = 'horizontal', className }: SeparatorProps) {
  return (
    <AriaSeparator
      orientation={orientation}
      className={cn(
        'shrink-0 bg-[var(--color-line)]',
        orientation === 'horizontal' ? 'h-px w-full' : 'h-full w-px',
        className,
      )}
    />
  );
}

export { Separator };
