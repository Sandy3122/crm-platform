import type { ComponentProps } from 'react';
import {
  Tab as AriaTab,
  TabList as AriaTabList,
  TabPanel as AriaTabPanel,
  Tabs as AriaTabs,
} from 'react-aria-components';
import { cn } from '@/lib/utils';

function Tabs({
  className,
  ...props
}: Omit<ComponentProps<typeof AriaTabs>, 'className'> & { className?: string }) {
  return <AriaTabs className={cn('flex flex-col', className)} {...props} />;
}

function TabList<T extends object>({
  className,
  ...props
}: Omit<ComponentProps<typeof AriaTabList<T>>, 'className'> & { className?: string }) {
  return (
    <AriaTabList
      className={cn(
        'flex gap-1 rounded-[var(--radius-control)] bg-[color-mix(in_srgb,var(--color-canvas)_80%,var(--color-line))] p-1',
        className,
      )}
      {...props}
    />
  );
}

function Tab({
  className,
  ...props
}: Omit<ComponentProps<typeof AriaTab>, 'className'> & { className?: string }) {
  return (
    <AriaTab
      className={cn(
        'cursor-default rounded-[calc(var(--radius-control)-2px)] px-3 py-1.5 text-sm font-medium text-[var(--color-muted)] outline-none transition-controls duration-[var(--duration-fast)]',
        'data-[hovered]:text-[var(--color-ink)] data-[selected]:bg-[var(--color-surface)] data-[selected]:text-[var(--color-ink)] data-[selected]:shadow-[var(--shadow-button)]',
        'data-[focus-visible]:ring-2 data-[focus-visible]:ring-[var(--color-focus)] data-[disabled]:opacity-50',
        className,
      )}
      {...props}
    />
  );
}

function TabPanel({
  className,
  ...props
}: Omit<ComponentProps<typeof AriaTabPanel>, 'className'> & { className?: string }) {
  return (
    <AriaTabPanel
      className={cn(
        'pt-4 text-[var(--color-ink)] outline-none data-[focus-visible]:ring-2 data-[focus-visible]:ring-[var(--color-focus)]',
        className,
      )}
      {...props}
    />
  );
}

export { Tab, TabList, TabPanel, Tabs };
