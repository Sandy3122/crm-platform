import type { ComponentProps } from 'react';
import { Tooltip as AriaTooltip, TooltipTrigger as AriaTooltipTrigger } from 'react-aria-components';
import { cn } from '@/lib/utils';

function TooltipTrigger({ delay = 700, ...props }: ComponentProps<typeof AriaTooltipTrigger>) {
  return <AriaTooltipTrigger delay={delay} {...props} />;
}

function Tooltip({
  className,
  offset = 6,
  ...props
}: Omit<ComponentProps<typeof AriaTooltip>, 'className'> & { className?: string }) {
  return (
    <AriaTooltip
      offset={offset}
      className={cn(
        'z-50 rounded-[var(--radius-control)] bg-[var(--color-ink)] px-2 py-1 text-xs text-[var(--color-surface)] shadow-[var(--shadow-float)] transition-opacity duration-[var(--duration-fast)] data-[entering]:opacity-0 data-[exiting]:opacity-0',
        className,
      )}
      {...props}
    />
  );
}

export { Tooltip, TooltipTrigger };
