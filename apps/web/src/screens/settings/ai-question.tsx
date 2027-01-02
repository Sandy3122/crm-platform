// A question the AI page asks before it goes on (M15-IX group C): turn on the automatic reply, and leave with changes not saved.
// The one confirm dialog (records/confirm-dialog.tsx) with a write that never fails: the answer is a click, the page does the work.
import type { ReactNode } from 'react';
import { useFormErrors } from '@/components/patterns/form-pattern';
import { ConfirmDialog } from '@/records/confirm-dialog';

export function AiQuestion({
  open,
  onClose,
  title,
  description,
  confirmLabel,
  pendingLabel,
  cancelLabel,
  pending = false,
  onConfirm,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description: string;
  confirmLabel: string;
  pendingLabel?: string;
  cancelLabel?: string;
  pending?: boolean;
  onConfirm: () => void;
}): ReactNode {
  const errors = useFormErrors();
  return (
    <ConfirmDialog
      open={open}
      onClose={onClose}
      title={title}
      description={description}
      confirmLabel={confirmLabel}
      pendingLabel={pendingLabel ?? confirmLabel}
      {...(cancelLabel ? { cancelLabel } : {})}
      write={{
        pending,
        message: null,
        failures: 0,
        locked: false,
        conflict: false,
        reloading: false,
        errors,
      }}
      onConfirm={onConfirm}
    />
  );
}
