import type { ComponentProps } from 'react';
import { ToggleButton, ToggleButtonGroup } from 'react-aria-components';
import { cn } from '@/lib/utils';

/**
 * One choice out of a few, always one selected (Day | Week). A radio group for the keyboard and screen readers
 * (arrow keys move, Tab leaves), drawn as joined buttons. The selected one is also marked by weight and fill, never
 * by colour alone. Items are `SegmentedItem`s with an `id`.
 */
export function SegmentedControl({
  className,
  ...props
}: Omit<
  ComponentProps<typeof ToggleButtonGroup>,
  'selectionMode' | 'disallowEmptySelection' | 'className'
> & {
  className?: string;
}) {
  return (
    <ToggleButtonGroup
      selectionMode="single"
      disallowEmptySelection
      className={cn(
        'inline-flex h-[var(--row-height)] rounded-[var(--radius-control)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] p-0.5',
        className,
      )}
      {...props}
    />
  );
}

export function SegmentedItem({
  className,
  ...props
}: Omit<ComponentProps<typeof ToggleButton>, 'className'> & { className?: string }) {
  return (
    <ToggleButton
      className={cn(
        'inline-flex h-full min-w-14 select-none items-center justify-center rounded-[calc(var(--radius-control)-2px)] px-3 text-[length:var(--text-base)] font-medium text-[color:var(--color-muted)] outline-none transition-colors duration-[var(--duration-fast)] not-data-[selected]:data-[hovered]:text-[color:var(--color-ink)] data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-1 data-[focus-visible]:outline-[color:var(--color-focus)] data-[selected]:bg-[var(--color-accent)] data-[selected]:font-semibold data-[selected]:text-[color:var(--color-on-accent)]',
        className,
      )}
      {...props}
    />
  );
}
