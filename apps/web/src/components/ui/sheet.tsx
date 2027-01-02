import type { ComponentProps, HTMLAttributes } from 'react';
import { Button, Dialog, DialogTrigger, Heading, Modal, ModalOverlay, Text } from 'react-aria-components';
import { cn } from '@/lib/utils';

type Side = 'start' | 'end' | 'top' | 'bottom';

const sideClasses: Record<Side, string> = {
  start:
    'inset-y-0 start-0 h-dvh max-h-dvh w-96 max-w-full data-[entering]:-translate-x-full data-[exiting]:-translate-x-full rtl:data-[entering]:translate-x-full rtl:data-[exiting]:translate-x-full',
  end: 'inset-y-0 end-0 h-dvh max-h-dvh w-96 max-w-full data-[entering]:translate-x-full data-[exiting]:translate-x-full rtl:data-[entering]:-translate-x-full rtl:data-[exiting]:-translate-x-full',
  top: 'inset-x-0 top-0 w-full data-[entering]:-translate-y-full data-[exiting]:-translate-y-full',
  bottom: 'inset-x-0 bottom-0 w-full data-[entering]:translate-y-full data-[exiting]:translate-y-full',
};

function SheetContent({
  side = 'end',
  className,
  children,
  isDismissable = true,
  isKeyboardDismissDisabled,
  isOpen,
  onOpenChange,
  wide = false,
  ...props
}: Omit<ComponentProps<typeof Modal>, 'children' | 'className'> & {
  side?: Side;
  /** a start or end sheet for reading (a log entry, a payload): the whole screen on a phone, 44rem from a tablet up */
  wide?: boolean;
  className?: string;
  children: ComponentProps<typeof Dialog>['children'];
}) {
  return (
    // `isOpen` and `onOpenChange` here make the sheet controlled without a DialogTrigger (a trigger-less
    // DialogTrigger warns: "a PressResponder was rendered without a pressable child")
    <ModalOverlay
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isDismissable={isDismissable}
      isKeyboardDismissDisabled={isKeyboardDismissDisabled}
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm transition-opacity duration-[var(--duration-normal)] data-[entering]:opacity-0 data-[exiting]:opacity-0"
    >
      <Modal
        {...props}
        className={cn(
          'fixed border-s border-[var(--color-line)] bg-[var(--color-surface)] text-[var(--color-ink)] shadow-[var(--shadow-elevated)] transition-transform duration-[var(--duration-normal)]',
          sideClasses[side],
          wide && (side === 'start' || side === 'end') ? 'w-full md:w-[min(44rem,100%)]' : null,
        )}
      >
        {/* the dialog takes focus when it opens: the global `:focus-visible` ring (unlayered, so it beats a plain utility) would
            draw a 2px line along its start edge; `!` removes it here only (its controls keep theirs) */}
        <Dialog className={cn('flex h-full max-h-full flex-col overflow-auto outline-none!', className)}>
          {children}
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}

function SheetHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex flex-col gap-1.5 p-6 pb-0', className)} {...props} />;
}

function SheetFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn('mt-auto flex flex-wrap items-center justify-end gap-2 p-6', className)} {...props} />
  );
}

function SheetTitle({ className, ...props }: Omit<ComponentProps<typeof Heading>, 'slot'>) {
  return (
    <Heading
      slot="title"
      className={cn('text-base font-semibold text-[var(--color-ink)]', className)}
      {...props}
    />
  );
}

function SheetDescription({ className, ...props }: ComponentProps<typeof Text>) {
  return (
    <Text slot="description" className={cn('text-sm text-[var(--color-muted)]', className)} {...props} />
  );
}

function SheetClose({ className, ...props }: ComponentProps<typeof Button>) {
  return (
    <Button
      slot="close"
      className={cn(
        'inline-flex items-center justify-center rounded-[var(--radius-control)] text-sm text-[var(--color-ink)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-focus)]',
        className as string,
      )}
      {...props}
    />
  );
}

export {
  DialogTrigger as SheetTrigger,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
};
export const Sheet = DialogTrigger;
