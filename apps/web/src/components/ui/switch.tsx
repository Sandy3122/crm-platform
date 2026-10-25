import { Switch as AriaSwitch, type SwitchProps } from 'react-aria-components';
import { cn } from '@/lib/utils';

export function Switch({ className, children, ...props }: SwitchProps) {
  return (
    <AriaSwitch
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
          <span className="flex h-5 w-9 shrink-0 items-center rounded-[var(--radius-full)] bg-[var(--color-control-border)] px-0.5 shadow-inner transition-colors duration-[var(--duration-fast)] group-data-[focus-visible]:outline-2 group-data-[focus-visible]:outline-offset-2 group-data-[focus-visible]:outline-[color:var(--color-focus)] group-data-[selected]:bg-[var(--color-accent)]">
            <span className="size-4 rounded-[var(--radius-full)] bg-[var(--color-surface)] shadow-sm transition-transform duration-[var(--duration-fast)] group-data-[selected]:translate-x-4 rtl:group-data-[selected]:-translate-x-4" />
          </span>
          {typeof children === 'function' ? children(values) : children}
        </>
      )}
    </AriaSwitch>
  );
}
