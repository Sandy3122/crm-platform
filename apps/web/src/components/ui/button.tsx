import type { Ref } from 'react';
import { Button as AriaButton, type ButtonProps as AriaButtonProps } from 'react-aria-components';
import { cn } from '@/lib/utils';

const base =
  'inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-[var(--radius-control)] border border-transparent text-[length:var(--text-base)] font-medium outline-none transition-controls duration-[var(--duration-normal)] data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-2 data-[focus-visible]:outline-[color:var(--color-focus)] data-[disabled]:pointer-events-none data-[disabled]:opacity-50 select-none';

const variants = {
  default:
    'bg-[image:var(--gradient-accent)] text-[color:var(--color-on-accent)] shadow-[var(--shadow-button)] data-[hovered]:bg-[image:var(--gradient-accent-hover)] data-[hovered]:shadow-md data-[pressed]:scale-[0.98] data-[pressed]:shadow-none',
  destructive:
    'bg-[var(--color-danger)] text-[color:var(--color-on-danger)] shadow-[var(--shadow-button)] data-[hovered]:brightness-110 data-[hovered]:shadow-md data-[pressed]:scale-[0.98] data-[pressed]:shadow-none',
  outline:
    'border-[color:var(--color-control-border)] bg-[var(--color-surface)] text-[color:var(--color-ink)] data-[hovered]:bg-[var(--color-canvas)] data-[hovered]:border-[color:var(--color-ink)] data-[pressed]:scale-[0.98]',
  secondary:
    'bg-[var(--color-canvas)] text-[color:var(--color-ink)] shadow-[var(--shadow-button)] data-[hovered]:bg-[var(--color-line)] data-[pressed]:scale-[0.98]',
  ghost:
    'bg-transparent text-[color:var(--color-muted)] data-[hovered]:text-[color:var(--color-ink)] data-[hovered]:bg-[var(--color-canvas)] data-[pressed]:bg-[var(--color-line)]',
  link: 'bg-transparent text-[color:var(--color-accent)] underline underline-offset-4 data-[hovered]:brightness-90',
};

const sizes = {
  default: 'h-9 px-4',
  sm: 'h-8 px-3 text-[length:var(--text-sm)]',
  lg: 'h-11 px-6 text-[length:var(--text-lg)]',
  icon: 'h-9 w-9',
};

interface ButtonProps extends AriaButtonProps {
  ref?: Ref<HTMLButtonElement>;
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
