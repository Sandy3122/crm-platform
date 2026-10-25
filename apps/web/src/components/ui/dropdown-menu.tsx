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
  ...props
}: ComponentProps<typeof Menu<T>> & {
  className?: string;
  popoverClassName?: string;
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
      <Menu className={cn('max-h-[inherit] overflow-auto p-1 outline-none', className)} {...props} />
    </Popover>
  );
}

function DropdownMenuItem({
  className,
  destructive,
  children,
  ...props
}: Omit<ComponentProps<typeof MenuItem>, 'className' | 'children'> & {
  className?: string;
  destructive?: boolean;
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
      {...props}
    >
      {({ isSelected, hasSubmenu }) => (
        <>
          <span className="flex-1">{children}</span>
          {isSelected ? <Icon icon={Check} name="Check" className="size-4" /> : null}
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
