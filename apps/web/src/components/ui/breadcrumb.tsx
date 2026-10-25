import { ChevronRight } from 'lucide-react';
import type { ComponentProps, HTMLAttributes } from 'react';
import { Breadcrumbs as AriaBreadcrumbs, Breadcrumb, Link } from 'react-aria-components';
import { cn } from '@/lib/utils';
import { Icon } from './icon';

function Breadcrumbs<T extends object>({
  className,
  ...props
}: Omit<ComponentProps<typeof AriaBreadcrumbs<T>>, 'className'> & { className?: string }) {
  return <AriaBreadcrumbs className={cn('flex items-center gap-1 text-sm', className)} {...props} />;
}

function BreadcrumbItem({
  className,
  ...props
}: Omit<ComponentProps<typeof Breadcrumb>, 'className'> & { className?: string }) {
  return <Breadcrumb className={cn('flex items-center gap-1 text-sm', className)} {...props} />;
}

function BreadcrumbLink({
  className,
  ...props
}: Omit<ComponentProps<typeof Link>, 'className'> & { className?: string }) {
  return (
    <Link
      className={cn(
        'rounded-[var(--radius-control)] text-[var(--color-muted)] outline-none transition-colors duration-[var(--duration-fast)]',
        'data-[hovered]:text-[var(--color-ink)] data-[hovered]:underline data-[focus-visible]:ring-2 data-[focus-visible]:ring-[var(--color-focus)]',
        'data-[current]:text-[var(--color-ink)]',
        className,
      )}
      {...props}
    />
  );
}

function BreadcrumbPage({ className, ...props }: HTMLAttributes<HTMLSpanElement>) {
  return <span aria-current="page" className={cn('text-[var(--color-ink)]', className)} {...props} />;
}

function BreadcrumbSeparator({ className, ...props }: HTMLAttributes<HTMLSpanElement>) {
  return (
    <span role="presentation" aria-hidden className={cn('text-[var(--color-muted)]', className)} {...props}>
      <Icon icon={ChevronRight} name="ChevronRight" className="size-4" />
    </span>
  );
}

export { BreadcrumbItem, BreadcrumbLink, BreadcrumbPage, BreadcrumbSeparator, Breadcrumbs };
