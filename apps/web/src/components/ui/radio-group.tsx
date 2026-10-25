import {
  Radio as AriaRadio,
  RadioGroup as AriaRadioGroup,
  type RadioGroupProps,
  type RadioProps,
} from 'react-aria-components';
import { cn } from '@/lib/utils';

export function RadioGroup({ className, ...props }: RadioGroupProps) {
  return (
    <AriaRadioGroup
      className={(values) =>
        cn('flex flex-col gap-2', typeof className === 'function' ? className(values) : className)
      }
      {...props}
    />
  );
}

export function Radio({ className, children, ...props }: RadioProps) {
  return (
    <AriaRadio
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
          <span className="flex size-4 shrink-0 items-center justify-center rounded-[var(--radius-full)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] group-data-[focus-visible]:outline-2 group-data-[focus-visible]:outline-offset-2 group-data-[focus-visible]:outline-[color:var(--color-focus)] group-data-[invalid]:border-[color:var(--color-danger)] group-data-[selected]:border-[color:var(--color-accent)]">
            <span className="size-2 rounded-[var(--radius-full)] bg-[var(--color-accent)] opacity-0 transition-opacity duration-[var(--duration-fast)] group-data-[selected]:opacity-100" />
          </span>
          {typeof children === 'function' ? children(values) : children}
        </>
      )}
    </AriaRadio>
  );
}
