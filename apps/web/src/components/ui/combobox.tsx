import { ChevronDown } from 'lucide-react';
import {
  ComboBox as AriaComboBox,
  type ComboBoxProps as AriaComboBoxProps,
  Button,
  Input,
  ListBox,
  ListBoxItem,
  type ListBoxItemProps,
  Popover,
} from 'react-aria-components';
import { FieldError } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { inputClass } from '@/components/ui/input';
import { FieldDescription, Label } from '@/components/ui/label';
import { itemClass, listBoxClass, popoverClass } from '@/components/ui/select';
import { cn } from '@/lib/utils';

interface ComboBoxProps<T extends object> extends Omit<AriaComboBoxProps<T>, 'children'> {
  placeholder?: string;
  /** said in the list when nothing matches (the list stays open to say it) */
  emptyText?: string;
  /** a visible label wired to the box (else name it with aria-label or aria-labelledby), as on Select */
  label?: string;
  /** a help line under the label */
  description?: string;
  /** the error under the box; also marks the box invalid */
  errorMessage?: string;
  /** more for the text box: spell-check off, a direction */
  inputProps?: Omit<React.ComponentProps<typeof Input>, 'placeholder'>;
  children: React.ReactNode | ((item: T) => React.ReactNode);
}

export function ComboBox<T extends object>({
  className,
  placeholder,
  emptyText,
  label,
  description,
  errorMessage,
  inputProps,
  children,
  items,
  ...props
}: ComboBoxProps<T>) {
  return (
    <AriaComboBox
      className={(values) =>
        cn(
          'flex w-full flex-col',
          label && 'gap-1',
          typeof className === 'function' ? className(values) : className,
        )
      }
      items={items}
      {...(emptyText ? { allowsEmptyCollection: true } : {})}
      {...(errorMessage ? { isInvalid: true } : {})}
      {...props}
    >
      {label ? <Label>{label}</Label> : null}
      {description ? <FieldDescription>{description}</FieldDescription> : null}
      <div className="relative flex w-full items-center">
        <Input
          {...inputProps}
          placeholder={placeholder}
          className={(values) =>
            cn(
              inputClass,
              'pe-10',
              typeof inputProps?.className === 'function'
                ? inputProps.className(values)
                : inputProps?.className,
            )
          }
        />
        <Button className="absolute end-1 flex size-8 items-center justify-center rounded-[var(--radius-control)] text-[color:var(--color-muted)] outline-none data-[focus-visible]:outline-2 data-[focus-visible]:outline-[color:var(--color-focus)] data-[disabled]:opacity-50">
          <Icon icon={ChevronDown} name="ChevronDown" className="size-4" />
        </Button>
      </div>
      {errorMessage ? <FieldError>{errorMessage}</FieldError> : null}
      <Popover className={popoverClass}>
        <ListBox
          className={listBoxClass}
          {...(emptyText
            ? {
                renderEmptyState: () => (
                  <p className="px-2 py-2 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
                    {emptyText}
                  </p>
                ),
              }
            : {})}
        >
          {children}
        </ListBox>
      </Popover>
    </AriaComboBox>
  );
}

export function ComboBoxItem({ className, ...props }: ListBoxItemProps) {
  return (
    <ListBoxItem
      className={(values) => cn(itemClass, typeof className === 'function' ? className(values) : className)}
      {...props}
    />
  );
}
