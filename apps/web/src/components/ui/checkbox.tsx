import { Checkbox as AriaCheckbox, type CheckboxProps } from 'react-aria-components';
import { cn } from '@/lib/utils';

export function Checkbox({ className, children, ...props }: CheckboxProps) {
  return (
    <AriaCheckbox
      className={(values) =>
        cn(
          'group flex items-center gap-2 text-[length:var(--text-base)] text-[color:var(--color-ink)] data-[disabled]:opacity-50',
          typeof className === 'function' ? className(values) : className,
        )
      }
      {...props}
    >
      {(values) => (
        <>
          <span className="flex size-4 shrink-0 items-center justify-center rounded-[min(var(--radius-control),4px)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] text-[color:var(--color-on-accent)] shadow-[var(--shadow-button)] transition-colors duration-[var(--duration-fast)] group-data-[focus-visible]:outline-2 group-data-[focus-visible]:outline-offset-2 group-data-[focus-visible]:outline-[color:var(--color-focus)] group-data-[invalid]:border-[color:var(--color-danger)] group-data-[selected]:border-[color:var(--color-accent)] group-data-[selected]:bg-[var(--color-accent)] group-data-[indeterminate]:border-[color:var(--color-accent)] group-data-[indeterminate]:bg-[var(--color-accent)]">
            <svg viewBox="0 0 16 16" aria-hidden className="size-3 fill-none stroke-current stroke-2">
              {values.isIndeterminate ? (
                <path d="M3 8h10" />
              ) : values.isSelected ? (
                <path d="M3 8.5l3 3 7-7" />
              ) : null}
            </svg>
          </span>
          {typeof children === 'function' ? children(values) : children}
        </>
      )}
    </AriaCheckbox>
  );
}
