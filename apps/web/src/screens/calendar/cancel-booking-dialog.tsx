// "Cancel booking" (M2-12): a form with a required reason, not a confirm dialog (DESIGN_SYSTEM.md allows three confirm
// dialogs and this is not one). It opens from the sheet, mostly from the refusal that the last person on a booking
// cannot be removed ("Cancel the booking instead"). POST /v1/bookings/{id}/cancel with `{reason, reason_code}` (reason
// 1 to 300 characters; reason_code patient or clinic, a required choice, M6-04a) through the shared write. The reason
// is staff text and is never shown back or logged. A refusal shows in the form and takes focus. The safe button says what is kept ("Keep booking") and sends nothing.
import { useEffect, useRef, useState } from 'react';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { useFallbackFocus } from '@/records/focus';
import { firstInvalid } from '@/records/form-sheet';
import { lower, t } from '@/records/t';
import { type CancelCode, refusalText, useCancelBooking } from './attendee-writes';
import { useFocusFirst } from './focus-first';
import { WhoCancelled, whoRequired } from './who-cancelled';
import { bookingWord } from './words';

export const REASON_MAX = 300;

type Cancel = ReturnType<typeof useCancelBooking>;

function CancelForm({
  bookingId,
  write,
  refusal,
  onClose,
  onCancelled,
}: {
  bookingId: string;
  write: Cancel['write'];
  refusal: Cancel['refusal'];
  onClose: () => void;
  onCancelled: () => void;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [who, setWho] = useState<CancelCode | null>(null);
  const [whoError, setWhoError] = useState<string | null>(null);
  const [checks, setChecks] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const failuresAtOpen = useRef(write.failures);
  useFocusFirst(formRef, 'textarea');
  const message = refusalText(write, refusal);
  const word = lower(bookingWord());

  useEffect(() => {
    if (write.failures === failuresAtOpen.current && checks === 0) return;
    (firstInvalid(formRef.current) ?? alertRef.current)?.focus();
  }, [write.failures, checks]);

  const submit = async () => {
    const trimmed = reason.trim();
    const missingReason = trimmed.length === 0;
    if (missingReason || !who) {
      setError(missingReason ? t('calendar.cancel.reasonRequired', 'Give a reason.') : null);
      setWhoError(who ? null : whoRequired());
      setChecks((n) => n + 1);
      return;
    }
    setError(null);
    setWhoError(null);
    if (await write.submit({ id: bookingId, reason: trimmed, reasonCode: who })) onCancelled();
  };

  return (
    <form
      ref={formRef}
      noValidate
      aria-busy={write.pending}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t('calendar.cancel.title', 'Cancel {booking}', { booking: word })}</DialogTitle>
        <DialogDescription>
          {t(
            'calendar.cancel.description',
            'Everyone still booked is cancelled and the time is free again. Give a reason and say who cancelled.',
          )}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-4 px-6 pt-4">
        <FormErrorSummary ref={alertRef} message={message} />
        <Field
          label={t('calendar.cancel.reason', 'Reason')}
          value={reason}
          isInvalid={!!error}
          errorMessage={error ?? ''}
          onChange={(v) => {
            setReason(v);
            setError(null);
          }}
        >
          <Textarea maxLength={REASON_MAX} />
        </Field>
        <WhoCancelled
          value={who}
          error={whoError}
          onChange={(code) => {
            setWho(code);
            setWhoError(null);
          }}
        />
      </div>
      <DialogFooter>
        <Button variant="outline" onPress={onClose} isDisabled={write.pending}>
          {t('calendar.cancel.keep', 'Keep {booking}', { booking: word })}
        </Button>
        <Button type="submit" variant="destructive" isPending={write.pending}>
          {({ isPending }) =>
            isPending ? (
              <>
                <Spinner decorative size="sm" tone="current" />
                {t('calendar.cancel.cancelling', 'Cancelling…')}
              </>
            ) : (
              t('calendar.cancel.submit', 'Cancel {booking}', { booking: word })
            )
          }
        </Button>
      </DialogFooter>
    </form>
  );
}

export function CancelBookingDialog({
  open,
  bookingId,
  onClose,
  onCancelled,
  fallbackFocus,
}: {
  open: boolean;
  bookingId: string;
  onClose: () => void;
  /** the booking is cancelled (and read again) */
  onCancelled: () => void;
  /** where focus goes when the button that opened this is gone by the time it closes */
  fallbackFocus: () => HTMLElement | null;
}) {
  // the write outlives the form, so Escape cannot lose a running cancel
  const { write, refusal } = useCancelBooking(bookingId);
  const reset = useRef(write.reset);
  reset.current = write.reset;
  useEffect(() => {
    if (open) reset.current();
  }, [open]);
  useFallbackFocus(open, fallbackFocus);
  return (
    <DialogContent
      isOpen={open}
      isDismissable={false}
      isKeyboardDismissDisabled={write.pending}
      onOpenChange={(next) => !next && !write.pending && onClose()}
    >
      <CancelForm
        bookingId={bookingId}
        write={write}
        refusal={refusal}
        onClose={onClose}
        onCancelled={onCancelled}
      />
    </DialogContent>
  );
}
