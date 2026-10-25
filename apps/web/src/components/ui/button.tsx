import { Button as AriaButton, type ButtonProps as AriaButtonProps } from 'react-aria-components';
import { cn } from '@/lib/utils';

const base =
  'inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-[var(--radius-control)] border border-transparent text-[length:var(--text-base)] font-medium outline-none transition-colors duration-[var(--duration-fast)] data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-2 data-[focus-visible]:outline-[color:var(--color-focus)] data-[disabled]:pointer-events-none data-[disabled]:opacity-50';

const variants = {
  default:
    'bg-[var(--color-accent)] text-[color:var(--color-canvas)] data-[hovered]:brightness-110 data-[pressed]:brightness-90',
  destructive:
    'bg-[var(--color-danger)] text-[color:var(--color-canvas)] data-[hovered]:brightness-110 data-[pressed]:brightness-90',
  outline:
    'border-[color:var(--color-control-border)] bg-transparent text-[color:var(--color-ink)] data-[hovered]:bg-[var(--color-canvas)] data-[pressed]:bg-[var(--color-line)]',
  secondary:
    'bg-[var(--color-line)] text-[color:var(--color-ink)] data-[hovered]:brightness-95 data-[pressed]:brightness-90',
  ghost:
    'bg-transparent text-[color:var(--color-ink)] data-[hovered]:bg-[var(--color-canvas)] data-[pressed]:bg-[var(--color-line)]',
  link: 'bg-transparent text-[color:var(--color-accent)] underline underline-offset-4 data-[hovered]:brightness-90',
};

const sizes = {
  default: 'h-9 px-4',
  sm: 'h-8 px-3 text-[length:var(--text-sm)]',
  lg: 'h-10 px-5',
  icon: 'h-9 w-9',
};

interface ButtonProps extends AriaButtonProps {
  variant?: keyof typeof variants;
  size?: keyof typeof sizes;
}

export function Button({ className, variant = 'default', size = 'default', ...props }: ButtonProps) {
  return (
    <AriaButton
      className={(values) =>
        cn(
          base,
          variants[variant],
          sizes[size],
          typeof className === 'function' ? className(values) : className,
        )
      }
      {...props}
    />
  );
}
