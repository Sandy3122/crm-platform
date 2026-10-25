import { ChevronDown } from 'lucide-react';
import {
  Select as AriaSelect,
  type SelectProps as AriaSelectProps,
  Button,
  ListBox,
  ListBoxItem,
  type ListBoxItemProps,
  Popover,
  SelectValue,
} from 'react-aria-components';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils';

export const popoverClass =
  'min-w-[var(--trigger-width)] overflow-auto rounded-[var(--radius-panel)] border border-[color:var(--color-line)] bg-[var(--color-surface)] shadow-[var(--shadow-float)]';

export const listBoxClass = 'max-h-72 p-1 outline-none';

export const itemClass =
  'flex min-h-8 cursor-default items-center rounded-[var(--radius-control)] px-2 py-1 text-[length:var(--text-base)] text-[color:var(--color-ink)] outline-none data-[focused]:bg-[var(--color-accent)] data-[focused]:text-[color:var(--color-on-accent)] data-[hovered]:bg-[var(--color-accent)] data-[hovered]:text-[color:var(--color-on-accent)] data-[disabled]:opacity-50';

interface SelectProps<T extends object> extends Omit<AriaSelectProps<T>, 'children'> {
  placeholder?: string;
  items?: Iterable<T>;
  children: React.ReactNode | ((item: T) => React.ReactNode);
}

export function Select<T extends object>({
  className,
  placeholder,
  items,
  children,
  ...props
}: SelectProps<T>) {
  return (
    <AriaSelect
      className={(values) =>
        cn('flex w-full flex-col', typeof className === 'function' ? className(values) : className)
      }
      placeholder={placeholder}
      {...props}
    >
      <Button className="flex h-[var(--row-height)] w-full items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] px-3 text-start text-[length:var(--text-base)] text-[color:var(--color-ink)] outline-none transition-colors duration-[var(--duration-fast)] data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-1 data-[focus-visible]:outline-[color:var(--color-focus)] data-[invalid]:border-[color:var(--color-danger)] data-[disabled]:opacity-50">
        <SelectValue className="truncate data-[placeholder]:text-[color:var(--color-muted)]" />
        <Icon
          icon={ChevronDown}
          name="ChevronDown"
          className="size-4 shrink-0 text-[color:var(--color-muted)]"
        />
      </Button>
      <Popover className={popoverClass}>
        <ListBox items={items} className={listBoxClass}>
          {children}
        </ListBox>
      </Popover>
    </AriaSelect>
  );
}

export function SelectItem({ className, ...props }: ListBoxItemProps) {
  return (
    <ListBoxItem
      className={(values) => cn(itemClass, typeof className === 'function' ? className(values) : className)}
      {...props}
    />
  );
}
