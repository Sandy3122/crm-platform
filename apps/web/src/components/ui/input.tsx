import type { Ref } from 'react';
import { Input as AriaInput, type InputProps } from 'react-aria-components';
import { cn } from '@/lib/utils';

export const inputClass =
  'h-[var(--row-height)] w-full rounded-[var(--radius-control)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] px-3 text-[length:var(--text-base)] text-[color:var(--color-ink)] outline-none transition-controls duration-[var(--duration-normal)] placeholder:text-[color:var(--color-muted)] data-[focus-visible]:border-[color:var(--color-accent)] data-[focus-visible]:outline-2 data-[focus-visible]:outline-offset-[-1px] data-[focus-visible]:outline-[color:var(--color-focus)] data-[focused]:border-[color:var(--color-accent)] data-[focused]:outline-2 data-[focused]:outline-offset-[-1px] data-[focused]:outline-[color:var(--color-focus)] data-[invalid]:border-[color:var(--color-danger)] data-[disabled]:opacity-50';

export function Input({ className, ...props }: InputProps & { ref?: Ref<HTMLInputElement> }) {
  return (
    <AriaInput
      className={(values) => cn(inputClass, typeof className === 'function' ? className(values) : className)}
      {...props}
    />
  );
}
