import type { ComponentProps } from 'react';
import { Popover as AriaPopover, DialogTrigger, OverlayArrow } from 'react-aria-components';
import { cn } from '@/lib/utils';

function Popover({
  className,
  children,
  offset = 6,
  ...props
}: Omit<ComponentProps<typeof AriaPopover>, 'className'> & { className?: string }) {
  return (
    <AriaPopover
      offset={offset}
      className={cn(
        'z-50 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] text-[var(--color-ink)] shadow-[var(--shadow-elevated)] outline-none transition-[opacity,transform] duration-[var(--duration-fast)] data-[entering]:scale-95 data-[entering]:opacity-0 data-[exiting]:scale-95 data-[exiting]:opacity-0',
        className,
      )}
      {...props}
    >
      {(renderProps) => (
        <>
          <OverlayArrow className="group">
            <svg
              width={12}
              height={12}
              viewBox="0 0 12 12"
              aria-hidden
              className="block fill-[var(--color-surface)] stroke-[var(--color-line)] group-data-[placement=bottom]:rotate-180 group-data-[placement=start]:-rotate-90 group-data-[placement=end]:rotate-90"
            >
              <path d="M0 0 L6 6 L12 0" />
            </svg>
          </OverlayArrow>
          {typeof children === 'function' ? children(renderProps) : children}
        </>
      )}
    </AriaPopover>
  );
}

export { DialogTrigger as PopoverTrigger, Popover };
