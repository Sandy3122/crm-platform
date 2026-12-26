// The confirm step of a People or Our team action: what will happen, the reason and the ticket, then the action. If the
// server asks for the authenticator code (step-up), the console's one prompt opens over this dialog and the action is
// repeated once after a good code (the client does that); a refusal stays in this dialog with its words.
import { ReasonField, reasonMissing, TicketField } from '@ops/components/why-fields';
import { isTicket, normalTicket } from '@ops/lib/people-rules';
import { peopleProblemWords } from '@ops/lib/people-words';
import { t } from '@ops/lib/t';
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';

export interface ActionDialogProps {
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  reasons: readonly string[];
  /** required: the server refuses without one; optional: sent when given; none: not asked */
  ticket: 'required' | 'optional' | 'none';
  initialTicket?: string;
  /** more fields above the reason (a role, an address) */
  children?: ReactNode;
  /** a check of the extra fields; the words to show, or null when they are fine */
  check?: () => string | null;
  onConfirm: (why: { reason: string; ticket: string | undefined }) => Promise<void>;
  onClose: () => void;
}

export function ActionDialog(p: ActionDialogProps) {
  // no reason is chosen for the operator: they pick one each time
  const [reason, setReason] = useState<string | null>(null);
  const [ticket, setTicket] = useState(p.initialTicket ?? '');
  const [reasonError, setReasonError] = useState<string | undefined>();
  const [ticketError, setTicketError] = useState<string | undefined>();
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // which wrong field to focus once its error is drawn (a count, so the same field twice still moves focus)
  const [focusWrong, setFocusWrong] = useState<{ field: 'reason' | 'ticket'; n: number } | null>(null);
  const summary = useRef<HTMLDivElement>(null);
  const reasonTrigger = useRef<HTMLButtonElement>(null);
  const ticketInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (failure) summary.current?.focus();
  }, [failure]);
  useEffect(() => {
    if (focusWrong?.field === 'reason') reasonTrigger.current?.focus();
    if (focusWrong?.field === 'ticket') ticketInput.current?.focus();
  }, [focusWrong]);

  const close = () => {
    if (!busy) p.onClose();
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const extra = p.check?.() ?? null;
    if (extra) {
      setFailure(extra);
      return;
    }
    const typed = ticket.trim();
    const ticketWrong = (p.ticket === 'required' || typed) && p.ticket !== 'none' && !isTicket(typed);
    setReasonError(reason ? undefined : reasonMissing());
    setTicketError(
      ticketWrong ? t('ops.why.ticketInvalid', 'Enter the ticket reference, like OPS-1234.') : undefined,
    );
    if (!reason || ticketWrong) {
      setFocusWrong((f) => ({ field: !reason ? 'reason' : 'ticket', n: (f?.n ?? 0) + 1 }));
      return;
    }
    setFailure(null);
    setBusy(true);
    try {
      await p.onConfirm({ reason, ticket: p.ticket !== 'none' && typed ? normalTicket(typed) : undefined });
    } catch (err) {
      setBusy(false);
      setFailure(peopleProblemWords(err));
    }
  };

  return (
    <DialogContent
      isOpen
      onOpenChange={(o) => (o ? undefined : close())}
      isDismissable={!busy}
      role="alertdialog"
    >
      <form onSubmit={submit} noValidate>
        <DialogHeader>
          <DialogTitle>{p.title}</DialogTitle>
          <DialogDescription>{p.description}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 px-6 pt-4">
          <FormErrorSummary ref={summary} message={failure} />
          {p.children}
          <ReasonField
            reasons={p.reasons}
            value={reason}
            onChange={(v) => {
              setReason(v);
              setReasonError(undefined);
            }}
            error={reasonError}
            triggerRef={reasonTrigger}
          />
          {p.ticket !== 'none' && (
            <TicketField
              value={ticket}
              onChange={(v) => {
                setTicket(v);
                setTicketError(undefined);
              }}
              error={ticketError}
              optional={p.ticket === 'optional'}
              inputRef={ticketInput}
            />
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" onPress={close} isDisabled={busy}>
            {t('ops.action.cancel', 'Cancel')}
          </Button>
          <Button type="submit" variant={p.destructive ? 'destructive' : 'default'} isDisabled={busy}>
            {busy ? <Spinner size="sm" tone="current" decorative /> : null}
            {p.confirmLabel}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
