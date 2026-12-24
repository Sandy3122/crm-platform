import { Check, ChevronRight } from 'lucide-react';
import type { ComponentProps } from 'react';
import {
  Header,
  Menu,
  MenuItem,
  MenuSection,
  MenuTrigger,
  Popover,
  Separator,
  SubmenuTrigger,
} from 'react-aria-components';
import { cn } from '@/lib/utils';
import { Icon } from './icon';

function DropdownMenuContent<T extends object>({
  className,
  popoverClassName,
  placement,
  header,
  ...props
}: ComponentProps<typeof Menu<T>> & {
  className?: string;
  popoverClassName?: string;
  /** a visible heading that only repeats the name the menu already has from its trigger: drawn, not read again */
  header?: React.ReactNode;
  placement?: ComponentProps<typeof Popover>['placement'];
}) {
  return (
    <Popover
      placement={placement}
      className={cn(
        'z-50 min-w-40 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] text-[var(--color-ink)] shadow-[var(--shadow-float)] transition-[opacity,transform] duration-[var(--duration-fast)] data-[entering]:scale-95 data-[entering]:opacity-0 data-[exiting]:scale-95 data-[exiting]:opacity-0',
        popoverClassName,
      )}
    >
      {header ? (
        <div
          aria-hidden
          className="px-3 pt-2 pb-0.5 text-[length:var(--text-xs)] font-medium text-[var(--color-muted)]"
        >
          {header}
        </div>
      ) : null}
      <Menu className={cn('max-h-[inherit] overflow-auto p-1 outline-none', className)} {...props} />
    </Popover>
  );
}

function DropdownMenuItem({
  className,
  destructive,
  current,
  children,
  ...props
}: Omit<ComponentProps<typeof MenuItem>, 'className' | 'children' | 'render'> & {
  className?: string;
  destructive?: boolean;
  /** the item is the page that is open (a link item): announced as the current page and drawn with a tick */
  current?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <MenuItem
      className={cn(
        'flex cursor-default items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-sm outline-none',
        'data-[focused]:bg-[var(--color-accent)] data-[focused]:text-[var(--color-surface)] data-[hovered]:bg-[var(--color-accent)] data-[hovered]:text-[var(--color-surface)]',
        'data-[disabled]:opacity-50',
        destructive ? 'text-[var(--color-danger)]' : 'text-[var(--color-ink)]',
        className,
      )}
      {...(current
        ? {
            // a link item (it has an `href`) renders as <a>: the open page is the current page, not "checked"
            render: (domProps: object) => <a {...(domProps as ComponentProps<'a'>)} aria-current="page" />,
          }
        : {})}
      {...props}
    >
      {({ isSelected, hasSubmenu }) => (
        <>
          <span className="flex-1">{children}</span>
          {isSelected || current ? <Icon icon={Check} name="Check" className="size-4" /> : null}
          {hasSubmenu ? <Icon icon={ChevronRight} name="ChevronRight" className="size-4" /> : null}
        </>
      )}
    </MenuItem>
  );
}

function DropdownMenuSeparator({
  className,
  ...props
}: Omit<ComponentProps<typeof Separator>, 'className'> & { className?: string }) {
  return <Separator className={cn('-mx-1 my-1 h-px bg-[var(--color-line)]', className)} {...props} />;
}

function DropdownMenuLabel({ className, ...props }: ComponentProps<typeof Header>) {
  return (
    <Header
      className={cn('px-2 py-1.5 text-xs font-medium text-[var(--color-muted)]', className)}
      {...props}
    />
  );
}

export {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  MenuSection as DropdownMenuGroup,
  MenuTrigger as DropdownMenuTrigger,
  MenuTrigger as DropdownMenu,
  SubmenuTrigger as DropdownMenuSub,
};
