import { Search } from 'lucide-react';
import type { HTMLAttributes } from 'react';
import type {
  AutocompleteProps,
  ListBoxItemProps,
  ListBoxProps,
  ListBoxSectionProps,
  SearchFieldProps,
  SeparatorProps,
} from 'react-aria-components';
import {
  Autocomplete,
  Header,
  Input,
  ListBox,
  ListBoxItem,
  ListBoxSection,
  SearchField,
  Separator,
  useFilter,
} from 'react-aria-components';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils';

export interface CommandProps extends Omit<AutocompleteProps, 'children'> {
  className?: string;
  children?: React.ReactNode;
}

export function Command({ className, children, filter, ...props }: CommandProps) {
  const { contains } = useFilter({ sensitivity: 'base' });
  return (
    <Autocomplete filter={filter ?? contains} {...props}>
      <div
        className={cn(
          'flex w-full flex-col overflow-hidden rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] text-[var(--color-ink)]',
          className,
        )}
      >
        {children}
      </div>
    </Autocomplete>
  );
}

export function CommandInput({
  className,
  placeholder,
  ...props
}: Omit<SearchFieldProps, 'children' | 'placeholder'> & { placeholder?: string }) {
  return (
    <SearchField
      autoFocus
      className={cn(
        // the focus ring is drawn on the whole row, inside it: the global ring of the input sits outside it and was cut off at the top by the panel's clip
        'flex items-center gap-2 border-b border-[var(--color-line)] px-3 has-[input:focus-visible]:outline-2 has-[input:focus-visible]:-outline-offset-2 has-[input:focus-visible]:outline-[var(--color-focus)]',
        className as string,
      )}
      {...props}
    >
      <Icon icon={Search} name="Search" className="size-4 shrink-0 text-[var(--color-muted)]" />
      <Input
        {...(placeholder ? { placeholder } : {})}
        className="h-10 w-full bg-transparent text-sm text-[var(--color-ink)] outline-none placeholder:text-[var(--color-muted)] focus-visible:outline-none! [&::-webkit-search-cancel-button]:hidden"
      />
    </SearchField>
  );
}

export function CommandList<T extends object>({ className, ...props }: ListBoxProps<T>) {
  return (
    <ListBox className={cn('max-h-72 overflow-y-auto p-1 outline-none', className as string)} {...props} />
  );
}

export function CommandEmpty({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('py-6 text-center text-sm text-[var(--color-muted)]', className)} {...props} />;
}

export function CommandGroup<T extends object>({
  className,
  heading,
  children,
  ...props
}: Omit<ListBoxSectionProps<T>, 'children'> & {
  heading?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <ListBoxSection className={cn('py-1', className as string)} {...props}>
      {heading ? (
        <Header className="px-2 py-1.5 text-xs font-medium text-[var(--color-muted)]">{heading}</Header>
      ) : null}
      {children}
    </ListBoxSection>
  );
}

export function CommandItem<T extends object>({ className, ...props }: ListBoxItemProps<T>) {
  return (
    <ListBoxItem
      className={(values) =>
        cn(
          'flex cursor-default items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-sm outline-none',
          'data-[focused]:bg-[var(--color-accent)] data-[focused]:text-[var(--color-on-accent)]',
          'data-[hovered]:bg-[var(--color-accent)] data-[hovered]:text-[var(--color-on-accent)]',
          'data-[disabled]:opacity-50',
          typeof className === 'function' ? className(values) : className,
        )
      }
      {...props}
    />
  );
}

export function CommandSeparator({ className, ...props }: SeparatorProps) {
  return (
    <Separator className={cn('-mx-1 my-1 h-px bg-[var(--color-line)]', className as string)} {...props} />
  );
}

export function CommandShortcut({ className, ...props }: HTMLAttributes<HTMLSpanElement>) {
  return <span className={cn('ms-auto text-xs text-[color:inherit] opacity-80', className)} {...props} />;
}
