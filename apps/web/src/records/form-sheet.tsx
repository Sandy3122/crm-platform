// The side sheet every record form opens in (M1-18c1), and the form frame inside it.
// - FormSheet: the shell. It opens from a button on a list or record header and has no route, so nothing about the
//   form (and never a name) is in the address. Closing it unmounts the form, and its React state with it: there is
//   no draft store, nothing in localStorage or sessionStorage. A click outside does NOT close it (a slip would lose
//   what was typed); Escape and Cancel do (unless `escapeDisabled`: a key shown once leaves by Done only). The form body is a lazy chunk: `children` is rendered only while open.
// - SheetForm: the frame inside it: one summary for what is not tied to a field (with the Reload button after a
//   412), the fields, and the actions, whose main button names the exact action ("Create contact", "Save changes").
//   While sending it says "Creating…" or "Saving…" and is busy, but stays focusable (a pending Button), so a double
//   click sends one request and focus never falls to the page behind. After a refusal focus goes to the first
//   field to fix, or to the message; after Reload, to the note that says the typing is kept. After a 410 (the
//   record is gone or was merged away) nothing can be saved: the fields are read-only and only Close is offered.
import { RefreshCw, X } from 'lucide-react';
import { type FormEvent, type ReactNode, Suspense, useEffect, useRef, useState } from 'react';
import { FormActions, FormErrorSummary, FormErrorsProvider } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { SheetClose, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { t } from './t';
import type { useWrite } from './write';

/**
 * The first field to fix. A group (a radio group, a date range) is itself marked invalid but cannot take focus, so
 * focus goes to the first control inside it.
 */
export function firstInvalid(form: HTMLFormElement | null): HTMLElement | null {
  // a text field is marked `aria-invalid`; a select or a radio group is marked on its wrapper (`data-invalid`)
  const invalid = form?.querySelector<HTMLElement>('[aria-invalid="true"], [data-invalid="true"]');
  if (!invalid) return null;
  if (invalid.matches('input, select, textarea, button, [tabindex]')) return invalid;
  // a Select's wrapper holds its button and a hidden native select: the button first
  return (
    invalid.querySelector<HTMLElement>('button:not([disabled])') ??
    invalid.querySelector<HTMLElement>('input:not([type="hidden"])') ??
    invalid.querySelector<HTMLElement>('textarea') ??
    invalid
  );
}

/** The sheet's loading state in the layout of the form that follows: `fields` labelled inputs. */
function FormSkeleton({ fields }: { fields: number }) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-live="polite"
      data-state="loading"
      data-variant="form"
      className="flex flex-col gap-4 p-6"
    >
      <span className="sr-only">{t('states.loading', 'Loading')}</span>
      {Array.from({ length: fields }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed count of identical placeholders
        <div key={i} className="flex flex-col gap-2">
          <Skeleton className="h-3 w-28" />
          <Skeleton className="h-[var(--row-height)] w-full" />
        </div>
      ))}
    </div>
  );
}

export function FormSheet({
  open,
  onClose,
  title,
  description,
  fields = 1,
  escapeDisabled = false,
  wide = false,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  /** how many fields the form has, for its loading skeleton */
  fields?: number;
  /** Escape does not close it: something is on screen that cannot be shown again (a signing secret) */
  escapeDisabled?: boolean;
  /** a sheet for reading more than a form (a log entry): full screen on a phone, 44rem wider up, with a close button at the top end */
  wide?: boolean;
  /** the lazy form: only mounted while the sheet is open */
  children: ReactNode;
}) {
  return (
    <SheetContent
      isOpen={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      // a form never closes by a click outside it (typed work would be lost); a wide reading sheet does
      isDismissable={wide && !escapeDisabled}
      isKeyboardDismissDisabled={escapeDisabled}
      wide={wide}
      // wide: the header stays at the top and only the body scrolls, so the last section and its buttons are always reachable
      className={wide ? 'w-full overflow-hidden' : 'w-full'}
    >
      {wide ? (
        <SheetHeader className="shrink-0 flex-row items-start justify-between gap-3 border-b border-[var(--color-line)] pb-4">
          <div className="flex min-w-0 flex-col gap-1.5">
            <SheetTitle>{title}</SheetTitle>
            {description ? <SheetDescription>{description}</SheetDescription> : null}
          </div>
          <SheetClose
            aria-label={t('form.close', 'Close')}
            className="-me-2 -mt-1 size-9 shrink-0 hover:bg-[var(--color-canvas)] pointer-coarse:size-11"
          >
            <Icon icon={X} name="X" className="size-4" />
          </SheetClose>
        </SheetHeader>
      ) : (
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
          {description ? <SheetDescription>{description}</SheetDescription> : null}
        </SheetHeader>
      )}
      {wide ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" data-sheet-body>
          <Suspense fallback={<FormSkeleton fields={fields} />}>{open ? children : null}</Suspense>
        </div>
      ) : (
        <Suspense fallback={<FormSkeleton fields={fields} />}>{open ? children : null}</Suspense>
      )}
    </SheetContent>
  );
}

type Write = ReturnType<typeof useWrite>;

export function SheetForm({
  write,
  submitLabel,
  pendingLabel,
  onSubmit,
  onCancel,
  onReload,
  action,
  cancelLabel,
  saveOff = false,
  children,
}: {
  write: Pick<
    Write,
    'errors' | 'message' | 'conflict' | 'pending' | 'reloading' | 'reloaded' | 'locked' | 'failures'
  >;
  /** the exact action: "Create contact", "Save changes" */
  submitLabel: string;
  /** what the main button says while sending: "Creating…", "Saving…" */
  pendingLabel: string;
  onSubmit: () => void;
  onCancel: () => void;
  /** after a 412: read the record again and show its latest values in the fields not touched */
  onReload: () => void;
  /** another action next to the message, for example a link to the record this one was merged into */
  action?: ReactNode;
  /** the safe button's name when "Cancel" would mislead (something was already done: "Close") */
  cancelLabel?: string;
  /** no save button, and the safe button says "Close", while the fields stay readable and selectable (the record is gone) */
  saveOff?: boolean;
  children: ReactNode;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const noteRef = useRef<HTMLParagraphElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  // The pending button announces "pending" itself, but only while it has focus. When the form is sent from a field
  // (Enter) it has none, so then the status line says it: one announcement either way, never two.
  const [announce, setAnnounce] = useState(false);

  // after a refusal: the first field to fix, else the message
  useEffect(() => {
    if (write.failures === 0) return;
    (firstInvalid(formRef.current) ?? alertRef.current)?.focus();
  }, [write.failures]);

  // after Reload the button that had focus is gone: the note that says the typing is kept takes it
  useEffect(() => {
    if (write.reloaded) noteRef.current?.focus();
  }, [write.reloaded]);

  const handle = (event: FormEvent) => {
    event.preventDefault();
    setAnnounce(document.activeElement !== submitRef.current);
    onSubmit();
    // a check the form itself made (state set before the first await) has drawn its errors by the next frame:
    // land on the first field to fix. A refusal from the server is handled by the effect above.
    requestAnimationFrame(() => firstInvalid(formRef.current)?.focus());
  };
  return (
    <form
      ref={formRef}
      noValidate
      onSubmit={handle}
      aria-busy={write.pending}
      className="flex min-h-0 flex-1 flex-col"
    >
      <span role="status" className="sr-only">
        {write.pending && announce ? pendingLabel : ''}
      </span>
      <div className="flex flex-1 flex-col gap-4 p-6">
        <FormErrorsProvider errors={write.errors}>
          <FormErrorSummary
            ref={alertRef}
            message={write.message}
            action={
              write.conflict ? (
                <Button size="sm" variant="outline" onPress={onReload} isDisabled={write.reloading}>
                  <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
                  {t('form.reload', 'Reload')}
                </Button>
              ) : (
                action
              )
            }
          />
          {write.reloaded ? (
            <p
              ref={noteRef}
              tabIndex={-1}
              role="status"
              className="rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 text-[length:var(--text-sm)] text-[var(--color-ink)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
            >
              {t(
                'form.reloaded',
                'Reloaded. What you typed is still here. Check it against the latest version, then save again.',
              )}
            </p>
          ) : null}
          {/* after a 410 or a merge the fields are read-only (a disabled fieldset), and the message says why */}
          <fieldset
            disabled={write.locked}
            className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0 disabled:opacity-70"
          >
            {children}
          </fieldset>
        </FormErrorsProvider>
      </div>
      <FormActions className="px-6">
        <Button variant="outline" onPress={onCancel}>
          {write.locked || saveOff ? t('form.close', 'Close') : (cancelLabel ?? t('form.cancel', 'Cancel'))}
        </Button>
        {write.locked || saveOff ? null : (
          <Button ref={submitRef} type="submit" isPending={write.pending}>
            {({ isPending }) =>
              isPending ? (
                <>
                  <Spinner decorative size="sm" tone="current" />
                  {pendingLabel}
                </>
              ) : (
                submitLabel
              )
            }
          </Button>
        )}
      </FormActions>
    </form>
  );
}
