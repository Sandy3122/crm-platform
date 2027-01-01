import type { Ref } from 'react';
import { TextArea as AriaTextArea, type TextAreaProps } from 'react-aria-components';
import { cn } from '@/lib/utils';

export function Textarea({ className, ref, ...props }: TextAreaProps & { ref?: Ref<HTMLTextAreaElement> }) {
  return (
    <AriaTextArea
      ref={ref}
      className={(values) =>
        cn(
          'min-h-20 w-full resize-y rounded-[var(--radius-control)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] px-3 py-2 text-[length:var(--text-base)] text-[color:var(--color-ink)] shadow-[var(--shadow-button)] outline-none transition-controls duration-[var(--duration-normal)] placeholder:text-[color:var(--color-muted)] data-[focused]:border-[color:var(--color-accent)] data-[focused]:outline-2 data-[focused]:outline-offset-[-1px] data-[focused]:outline-[color:var(--color-focus)] data-[invalid]:border-[color:var(--color-danger)] data-[disabled]:opacity-50',
          typeof className === 'function' ? className(values) : className,
        )
      }
      {...props}
    />
  );
}
