// One money action (M17-11 to M17-13): a button that opens a short form with the action's own fields, a reason (never chosen
// in advance) and an optional ticket. With a preview, the first press asks the server for the dry run and shows it; the
// second press does it. Focus: to the first field when it opens, to the error or the result when one appears, and back to
// the button that opened it on Cancel. While it works the buttons say so and are aria-disabled.

import { OpsError } from '@ops/api/client';
import type { Why } from '@ops/api/money';
import { LabelledSelect, useFocusFirstError, useFocusOnFailure } from '@ops/components/business-form-parts';
import { TICKET } from '@ops/lib/business-form';
import { type MoneyReasonKind, moneyFieldWord, moneyProblemWords, moneyReasons } from '@ops/lib/money-words';
import { t } from '@ops/lib/t';
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { FormErrorSummary, FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SelectItem } from '@/components/ui/select';

export type FieldErrors = Record<string, string>;

export interface MoneyActionProps {
  /** the opener's label */
  label: string;
  /** the submit button's label (and its busy label) */
  doLabel: string;
  busyLabel: string;
  reasons: MoneyReasonKind;
  variant?: 'default' | 'outline';
  /** the action's own fields; errors are by field name */
  fields?: (errors: FieldErrors, clear: (field: string) => void) => ReactNode;
  /** checks the fields before sending; returns field errors (empty: fine) */
  check?: () => FieldErrors;
  /** the dry run: returns the sentence that says what will be written */
  preview?: (why: Why) => Promise<string>;
  /** does it; returns the sentence that says what was done */
  run: (why: Why) => Promise<string>;
  /** after it was done (reload the page's data) */
  onDone?: () => void;
}

export function MoneyAction(props: MoneyActionProps) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [tries, setTries] = useState(0);
  const [failure, setFailure] = useState<string | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const summary = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const result = useRef<HTMLParagraphElement>(null);
  const previewRef = useRef<HTMLParagraphElement>(null);
  const returnFocus = useRef(false);
  useFocusOnFailure(failure, summary);
  useFocusFirstError(errors, tries, form);
  useEffect(() => {
    if (done) result.current?.focus();
  }, [done]);
  useEffect(() => {
    if (previewText) previewRef.current?.focus();
  }, [previewText]);
  useEffect(() => {
    if (open) form.current?.querySelector<HTMLElement>('input, button')?.focus();
    else if (returnFocus.current) {
      returnFocus.current = false;
      opener.current?.focus();
    }
  }, [open]);

  const clear = (field: string) => {
    setErrors(({ [field]: _gone, ...rest }) => rest);
    setPreviewText(null);
  };
  const close = (back: boolean) => {
    returnFocus.current = back;
    setOpen(false);
    setReason('');
    setTicket('');
    setErrors({});
    setFailure(null);
    setPreviewText(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setFailure(null);
    const problems: FieldErrors = { ...(props.check?.() ?? {}) };
    if (!reason) problems.reason = 'required';
    const tk = ticket.trim();
    if (tk && !TICKET.test(tk)) problems.ticket = 'format';
    if (Object.keys(problems).length > 0) {
      setErrors(problems);
      setTries((n) => n + 1);
      return;
    }
    const why: Why = { reason, ...(tk ? { ticket: tk } : {}) };
    setBusy(true);
    try {
      if (props.preview && previewText === null) {
        setPreviewText(await props.preview(why));
        return;
      }
      const text = await props.run(why);
      close(false);
      setDone(text);
      props.onDone?.();
    } catch (err) {
      if (err instanceof OpsError && err.status === 422 && err.errors.length > 0) {
        setErrors(Object.fromEntries(err.errors.map((p) => [p.field, p.code])));
        setTries((n) => n + 1);
      } else setFailure(moneyProblemWords(err));
    } finally {
      setBusy(false);
    }
  };

  const word = (field: string) =>
    errors[field] ? moneyFieldWord(field, errors[field] as string) : undefined;
  const confirming = Boolean(props.preview) && previewText !== null;

  return (
    <div className="flex flex-col gap-3">
      {done ? (
        <p ref={result} tabIndex={-1} role="status" className="text-[length:var(--text-sm)] outline-none">
          {done}
        </p>
      ) : null}
      {open ? (
        <form
          ref={form}
          onSubmit={submit}
          noValidate
          className="flex flex-col gap-4 rounded-[var(--radius-control)] border border-[var(--color-line)] p-3"
        >
          <FormErrorSummary ref={summary} message={failure} />
          {props.fields ? (
            <div className="grid gap-4 sm:grid-cols-2">{props.fields(errors, clear)}</div>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <div data-field="reason">
              <LabelledSelect
                label={t('ops.form.reason', 'Reason')}
                selectedKey={reason || null}
                onChange={(v) => {
                  setReason(v);
                  setErrors(({ reason: _r, ...rest }) => rest);
                }}
                error={word('reason')}
                isRequired
              >
                {moneyReasons(props.reasons).map((o) => (
                  <SelectItem key={o.code} id={o.code}>
                    {o.label}
                  </SelectItem>
                ))}
              </LabelledSelect>
            </div>
            <div data-field="ticket">
              <FormField
                name="ticket"
                label={t('ops.money.ticket', 'Ticket (optional)')}
                description={t(
                  'ops.form.ticket.help',
                  'The support ticket that asked for this, like OPS-1234.',
                )}
                value={ticket}
                onChange={(v) => {
                  setTicket(v);
                  setErrors(({ ticket: _t, ...rest }) => rest);
                }}
                error={word('ticket')}
                validationBehavior="aria"
              >
                <Input dir="ltr" autoComplete="off" spellCheck={false} />
              </FormField>
            </div>
          </div>
          {previewText ? (
            <p
              ref={previewRef}
              tabIndex={-1}
              role="status"
              className="rounded-[var(--radius-control)] bg-[var(--color-canvas)] p-3 text-[length:var(--text-sm)] outline-none"
            >
              {previewText}
            </p>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" onPress={() => close(true)} aria-disabled={busy || undefined}>
              {t('ops.form.cancel', 'Cancel')}
            </Button>
            <Button type="submit" aria-disabled={busy || undefined}>
              {busy
                ? props.busyLabel
                : props.preview && !confirming
                  ? t('ops.money.check', 'Check')
                  : props.doLabel}
            </Button>
          </div>
        </form>
      ) : (
        <div>
          <Button
            ref={opener}
            variant={props.variant ?? 'outline'}
            onPress={() => {
              setDone(null);
              setOpen(true);
            }}
          >
            {props.label}
          </Button>
        </div>
      )}
    </div>
  );
}
