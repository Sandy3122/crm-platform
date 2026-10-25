import type { HTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

function ScrollArea({ className, tabIndex = 0, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      tabIndex={tabIndex}
      className={cn(
        'overflow-auto [scrollbar-color:var(--color-control-border)_transparent] [scrollbar-width:thin]',
        '[&::-webkit-scrollbar]:size-2 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-[var(--radius-full)] [&::-webkit-scrollbar-thumb]:bg-[var(--color-control-border)]',
        className,
      )}
      {...props}
    />
  );
}

export { ScrollArea };
