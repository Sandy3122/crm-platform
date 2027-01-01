import type { ComponentProps, HTMLAttributes } from 'react';
import { Button, Dialog, DialogTrigger, Heading, Modal, ModalOverlay, Text } from 'react-aria-components';
import { cn } from '@/lib/utils';

function DialogContent({
  className,
  children,
  isDismissable = true,
  isOpen,
  onOpenChange,
  isKeyboardDismissDisabled,
  role,
  wide = false,
  ...props
}: Omit<ComponentProps<typeof Modal>, 'children' | 'className'> & {
  className?: string;
  /** a two-column dialog (a form beside its preview): wider than the default on a large screen */
  wide?: boolean;
  /** `alertdialog` for a question that must be answered (the confirm dialog): it is announced as an alert */
  role?: 'dialog' | 'alertdialog';
  children: ComponentProps<typeof Dialog>['children'];
}) {
  return (
    // `isOpen` and `onOpenChange` make it controlled without a DialogTrigger (same as SheetContent)
    <ModalOverlay
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isKeyboardDismissDisabled={isKeyboardDismissDisabled}
      isDismissable={isDismissable}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm transition-opacity duration-[var(--duration-normal)] data-[entering]:opacity-0 data-[exiting]:opacity-0"
    >
      <Modal
        {...props}
        className={cn(
          'w-full transition-[opacity,transform] duration-[var(--duration-normal)] data-[entering]:scale-95 data-[entering]:opacity-0 data-[exiting]:scale-95 data-[exiting]:opacity-0',
          wide ? 'max-w-4xl' : 'max-w-lg',
        )}
      >
        <Dialog
          {...(role ? { role } : {})}
          className={cn(
            'max-h-[85dvh] overflow-auto rounded-[var(--radius-dialog)] border border-[var(--color-line)] bg-[var(--color-surface)] text-[var(--color-ink)] shadow-[var(--shadow-elevated)] outline-none',
            className,
          )}
        >
          {children}
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}

function DialogHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex flex-col gap-1.5 p-6 pb-0', className)} {...props} />;
}

function DialogFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex flex-wrap items-center justify-end gap-2 p-6', className)} {...props} />;
}

function DialogTitle({ className, ...props }: Omit<ComponentProps<typeof Heading>, 'slot'>) {
  return (
    <Heading
      slot="title"
      className={cn('text-base font-semibold text-[var(--color-ink)]', className)}
      {...props}
    />
  );
}

function DialogDescription({ className, ...props }: ComponentProps<typeof Text>) {
  return (
    <Text slot="description" className={cn('text-sm text-[var(--color-muted)]', className)} {...props} />
  );
}

function DialogClose({ className, ...props }: ComponentProps<typeof Button>) {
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
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
};
