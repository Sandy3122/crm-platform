import type { ComponentProps } from 'react';
import { Toaster as Sonner, toast } from 'sonner';

type ToasterProps = ComponentProps<typeof Sonner>;

export function Toaster({ toastOptions, ...props }: ToasterProps) {
  return (
    <Sonner
      richColors
      position="bottom-right"
      toastOptions={{
        ...toastOptions,
        classNames: {
          toast:
            'group !border !border-[var(--color-line)] !bg-[var(--color-surface)] !text-[var(--color-ink)] !rounded-[var(--radius-panel)] !shadow-[var(--shadow-elevated)] !text-sm',
          description: '!text-[var(--color-muted)]',
          ...toastOptions?.classNames,
        },
      }}
      {...props}
    />
  );
}

export { toast };
