// The one confirm dialog (M1-18c2, owner decision 2026-11-12; list extended in M3-13). Used for the actions on the
// list in docs/ui/DESIGN_SYSTEM.md ("Confirming an action"): unlink a company, close a deal, cancel an activity, mark
// attended, mark no-show, disconnect a Location from Unite, remove a WhatsApp number, "It is gone in Unite" (which
// cancels a booking), remove a person from a group booking (it asks who cancelled; M6-04a), close a month of the
// referral report, erase a contact, switch a standard message off, and the two actions that send real messages to
// patients: "Switch on from this time" and "Cover these visits too" (owner, 2026-12-07).
// - It names the exact action and the record in its title and its main button ("Unlink company", "Close deal").
// - Cancel has the initial focus, so Enter on opening never confirms. Escape and Cancel close it without sending.
// - It owns its pending and error state: while sending, the main button says "Closing…" and keeps focus (a pending
//   Button), Escape and Cancel do nothing; after a refusal the message is shown here and takes focus, and the dialog
//   stays open. After a 410 or a merge it offers Close only.
// - Focus goes back to the button that opened it. When that button is gone (the row was unlinked, the button became
//   "Reopen") `fallbackFocus` says where it goes instead, so it never falls to the page.
// - `children` hold the choices an action needs before it can run (close a deal: won or lost, and why).
import { RefreshCw } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
import { FormErrorSummary, FormErrorsProvider } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Icon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import { useFallbackFocus } from './focus';
import { firstInvalid } from './form-sheet';
import { t } from './t';
import type { useWrite } from './write';

type Write = ReturnType<typeof useWrite>;

export interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  /** the question, naming the action and the record: "Unlink this company?" */
  title: string;
  description?: string;
  /** the exact action: "Unlink company" */
  confirmLabel: string;
  /** what the main button says while sending: "Unlinking…" */
  pendingLabel: string;
  onConfirm: () => void;
  /** the write behind it: its pending state, message, conflict and lock */
  write: Pick<Write, 'pending' | 'message' | 'failures' | 'locked' | 'conflict' | 'reloading' | 'errors'>;
  /** after a 412 (an action that carries `expected_version`): read the record again */
  onReload?: () => void;
  /** the main button is the red one: the action cannot be undone from here */
  destructive?: boolean;
  /** the choices the action needs first; the dialog then stays closed to confirming until they are made */
  children?: ReactNode;
  confirmDisabled?: boolean;
  /** another action next to the message, for example a link to the record this one was merged into */
  action?: ReactNode;
  /** a check the dialog's own choices failed (nothing was sent): shown in the same message, which takes focus */
  notice?: string | null;
  /** what the cancel button says when "Cancel" would read like the action itself ("Keep activity") */
  cancelLabel?: string;
  /** a check of the dialog's own fields failed: bump this and focus goes to the first invalid field */
  checks?: number;
  /** where focus goes when the button that opened the dialog is gone */
  fallbackFocus?: () => HTMLElement | null;
}

export function ConfirmDialog({
  open,
  onClose,
  title,
  description,
  confirmLabel,
  pendingLabel,
  onConfirm,
  write,
  onReload,
  destructive = false,
  children,
  confirmDisabled = false,
  notice = null,
  action,
  cancelLabel,
  checks = 0,
  fallbackFocus,
}: ConfirmDialogProps) {
  const alertRef = useRef<HTMLDivElement>(null);

  // after a refusal, or a choice that is missing, the message takes focus (the dialog stays open)
  // (or the first of its own fields to fix, when it has any marked invalid)
  const bodyRef = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (write.failures === 0 && checks === 0 && !notice) return;
    (firstInvalid(bodyRef.current as unknown as HTMLFormElement | null) ?? alertRef.current)?.focus();
  }, [write.failures, checks, notice]);

  // closed: when the opener is gone and focus has fallen to the page, put it where the caller says
  useFallbackFocus(open, fallbackFocus);

  const close = () => {
    if (!write.pending) onClose();
  };

  return (
    <DialogContent
      role="alertdialog"
      isOpen={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      isDismissable={false}
      isKeyboardDismissDisabled={write.pending}
    >
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        {description ? <DialogDescription>{description}</DialogDescription> : null}
      </DialogHeader>
      {write.message || notice || action || children ? (
        <div className="flex flex-col gap-4 px-6 pt-4">
          <FormErrorSummary
            ref={alertRef}
            message={write.message ?? notice}
            action={
              write.conflict && onReload ? (
                <Button size="sm" variant="outline" onPress={onReload} isDisabled={write.reloading}>
                  <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
                  {t('form.reload', 'Reload')}
                </Button>
              ) : (
                action
              )
            }
          />
          {children ? (
            <FormErrorsProvider errors={write.errors}>
              <fieldset
                ref={bodyRef}
                disabled={write.locked}
                className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0 disabled:opacity-70"
              >
                {children}
              </fieldset>
            </FormErrorsProvider>
          ) : null}
        </div>
      ) : null}
      <DialogFooter>
        <Button variant="outline" autoFocus onPress={close} isDisabled={write.pending}>
          {write.locked ? t('form.close', 'Close') : (cancelLabel ?? t('form.cancel', 'Cancel'))}
        </Button>
        {write.locked ? null : (
          <Button
            variant={destructive ? 'destructive' : 'default'}
            isPending={write.pending}
            isDisabled={confirmDisabled}
            onPress={onConfirm}
          >
            {({ isPending }) =>
              isPending ? (
                <>
                  <Spinner decorative size="sm" tone="current" />
                  {pendingLabel}
                </>
              ) : (
                confirmLabel
              )
            }
          </Button>
        )}
      </DialogFooter>
    </DialogContent>
  );
}
