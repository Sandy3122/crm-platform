// The one flow of every owner action on the business page and the plan editor (M17-08 to M17-10): the action's own fields,
// Preview (the command's own dry run: counts and codes only, logged as a preview), then a reason code and a ticket, then
// the action. A refusal shows the command's code in plain words and the ids it names. Errors and results take the focus
// through an effect, so keyboard and screen-reader users land on them. Step-up (the authenticator code) is asked by the
// fetch client when the server wants it; a cancelled prompt comes back as a refusal here.

import type { Why } from '@ops/api/businesses';
import { type FieldProblem, OpsError } from '@ops/api/client';
import { LabelledSelect } from '@ops/components/business-form-parts';
import { actionFieldWord, actionProblemWords, actionReasons, type ReasonKind } from '@ops/lib/action-words';
import { checkWhy } from '@ops/lib/business-actions';
import { byField } from '@ops/lib/business-form';
import { t } from '@ops/lib/t';
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { FormErrorSummary, FormField } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SelectItem } from '@/components/ui/select';

export function ActionWhyFields({
  kind,
  reason,
  ticket,
  onReason,
  onTicket,
  errors,
  ticketOptional = false,
}: {
  kind: ReasonKind;
  reason: string;
  ticket: string;
  onReason: (v: string) => void;
  onTicket: (v: string) => void;
  errors: Record<string, string>;
  ticketOptional?: boolean;
}) {
  const words = (field: string) =>
    errors[field] ? actionFieldWord(field, errors[field] as string) : undefined;
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <div data-field="reason">
        <LabelledSelect
          label={t('ops.form.reason', 'Reason')}
          selectedKey={reason || null}
          onChange={onReason}
          error={words('reason')}
          isRequired
        >
          {actionReasons(kind).map((o) => (
            <SelectItem key={o.code} id={o.code}>
              {o.label}
            </SelectItem>
          ))}
        </LabelledSelect>
      </div>
      <div data-field="ticket">
        <FormField
          name="ticket"
          label={
            ticketOptional
              ? t('ops.form.ticketOptional', 'Ticket (optional)')
              : t('ops.form.ticket', 'Ticket')
          }
          description={t('ops.form.ticket.help', 'The support ticket that asked for this, like OPS-1234.')}
          value={ticket}
          onChange={onTicket}
          error={words('ticket')}
          isRequired={!ticketOptional}
          validationBehavior="aria"
        >
          <Input dir="ltr" autoComplete="off" spellCheck={false} autoCapitalize="characters" />
        </FormField>
      </div>
    </div>
  );
}

/** A panel of the business page or the plan editor: a titled section; `id` names its heading for its forms. */
export function ActionPanel({
  id,
  title,
  lead,
  children,
}: {
  id: string;
  title: string;
  lead?: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-labelledby={id}
      className="flex flex-col gap-4 rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)] p-4"
    >
      <div className="flex flex-col gap-1">
        <h2 id={id} className="text-[length:var(--text-lg)] font-medium">
          {title}
        </h2>
        {lead ? <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">{lead}</p> : null}
      </div>
      {children}
    </section>
  );
}

/** A result line that takes the focus when it appears (give it a new `key` for each result). */
export function ResultNote({ children, tone = 'done' }: { children: ReactNode; tone?: 'done' | 'warning' }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <div
      ref={ref}
      role="status"
      tabIndex={-1}
      className={`flex flex-col gap-2 rounded-[var(--radius-control)] border p-3 text-[length:var(--text-sm)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)] ${
        tone === 'warning'
          ? 'border-[color-mix(in_srgb,var(--color-warning)_35%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_8%,transparent)]'
          : 'border-[var(--color-line)] bg-[var(--color-canvas)]'
      }`}
    >
      {children}
    </div>
  );
}

/**
 * Focus back on the button that opened a flow when the flow is cancelled (not after it is done: then the result takes the
 * focus). Give each opener `id={openerId(key)}`; call `cancelled(key)` in the flow's Cancel before closing it.
 */
export function useOpenerFocus() {
  const prefix = useId();
  const pending = useRef<string | null>(null);
  const [seq, setSeq] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: seq is the trigger (the flow has closed)
  useEffect(() => {
    if (pending.current === null) return;
    document.getElementById(`${prefix}-${pending.current}`)?.focus();
    pending.current = null;
  }, [seq]);
  return {
    openerId: (key: string) => `${prefix}-${key}`,
    cancelled: (key: string) => {
      pending.current = key;
      setSeq((n) => n + 1);
    },
  };
}

/** Ids a refusal named, in a short list (ids only: never a name). */
export function IdList({ ids }: { ids: readonly string[] }) {
  if (ids.length === 0) return null;
  return (
    <ul
      className="flex flex-col gap-0.5 font-mono text-[length:var(--text-xs)] text-[var(--color-ink)]"
      dir="ltr"
    >
      {ids.slice(0, 20).map((id) => (
        <li key={id}>{id}</li>
      ))}
      {ids.length > 20 ? <li>{t('ops.ids.more', 'and {count} more', { count: ids.length - 20 })}</li> : null}
    </ul>
  );
}

export interface ActionFlowProps {
  reasonKind: ReasonKind;
  /** the flow's own fields, above the preview (their errors are the parent's: see onFieldProblems) */
  children?: ReactNode;
  /** the action's own field checks, before Preview and before the action */
  check?: () => FieldProblem[];
  /** field problems of the parent's own fields (from check or a 422), by field */
  onFieldProblems?: (problems: Record<string, string>) => void;
  /** the parent's field names, so a 422 naming one goes to the field and not to the summary */
  fields?: readonly string[];
  /** the dry run; its answer is drawn here. Without it the action has no preview (a setting such as the clinic phone). */
  preview?: () => Promise<ReactNode>;
  run: (why: Why) => Promise<void>;
  previewLabel?: string;
  confirmLabel: string;
  busyLabel?: string;
  destructive?: boolean;
  ticketOptional?: boolean;
  /** what a refusal may offer (accept and try again), from the refusal */
  onRefusal?: (e: OpsError) => ReactNode;
  /** a change of this value (the parent's fields changed) takes the flow back before its preview */
  draftKey?: string;
  onCancel?: () => void;
  /** the form's accessible name: the id of the heading it belongs to */
  labelledBy?: string;
}

export function ActionFlow({
  reasonKind,
  children,
  check,
  onFieldProblems,
  fields = [],
  preview,
  run,
  previewLabel = t('ops.action.preview', 'Preview'),
  confirmLabel,
  busyLabel = t('ops.action.working', 'Working…'),
  destructive = false,
  ticketOptional = false,
  onRefusal,
  draftKey = '',
  onCancel,
  labelledBy,
}: ActionFlowProps) {
  const [previewed, setPreviewed] = useState<ReactNode | null>(null);
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<{ words: string; error: OpsError | null; seq: number } | null>(null);
  const [invalidSeq, setInvalidSeq] = useState(0);
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const summary = useRef<HTMLDivElement>(null);
  const previewBox = useRef<HTMLDivElement>(null);
  const needsPreview = preview !== undefined && previewed === null;

  // the parent's fields changed after the preview: preview again before the action
  // biome-ignore lint/correctness/useExhaustiveDependencies: draftKey is the trigger
  useEffect(() => {
    setPreviewed(null);
    setFailure(null);
  }, [draftKey]);

  useEffect(() => {
    if (failure) summary.current?.focus();
  }, [failure]);

  useEffect(() => {
    if (invalidSeq > 0) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [invalidSeq]);

  useEffect(() => {
    if (previewed !== null) previewBox.current?.focus();
  }, [previewed]);

  const fail = (e: unknown) => {
    if (e instanceof OpsError && e.status === 422 && e.errors.length > 0) {
      const mine = e.errors.filter((p) => p.field === 'reason' || p.field === 'ticket');
      const theirs = e.errors.filter((p) => fields.includes(p.field));
      if (mine.length + theirs.length === e.errors.length) {
        setErrors(byField(mine));
        onFieldProblems?.(byField(theirs));
        setInvalidSeq((n) => n + 1);
        return;
      }
    }
    setFailure((f) => ({
      words: actionProblemWords(e),
      error: e instanceof OpsError ? e : null,
      seq: (f?.seq ?? 0) + 1,
    }));
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setFailure(null);
    const own = check?.() ?? [];
    const why = needsPreview
      ? []
      : checkWhy(reason, ticket).filter(
          (p) => !(ticketOptional && p.field === 'ticket' && p.code === 'required'),
        );
    onFieldProblems?.(byField(own));
    setErrors(byField(why));
    if (own.length + why.length > 0) {
      setInvalidSeq((n) => n + 1);
      return;
    }
    setBusy(true);
    try {
      if (needsPreview && preview) setPreviewed(await preview());
      else await run({ reason, ticket: ticket.trim() });
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const refusalExtra = failure?.error && onRefusal ? onRefusal(failure.error) : null;
  return (
    <form
      ref={form}
      onSubmit={submit}
      noValidate
      aria-labelledby={labelledBy}
      className="flex flex-col gap-4"
    >
      <FormErrorSummary
        ref={summary}
        message={failure?.words ?? null}
        action={
          failure && (failure.error?.ids.length || refusalExtra) ? (
            <div className="flex flex-col gap-2 text-[var(--color-ink)]">
              <IdList ids={failure.error?.ids ?? []} />
              {refusalExtra}
            </div>
          ) : undefined
        }
      />
      {children}
      {previewed !== null ? (
        <div
          ref={previewBox}
          tabIndex={-1}
          className="flex flex-col gap-2 rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-canvas)] p-3 text-[length:var(--text-sm)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
        >
          <p className="font-medium">{t('ops.action.previewTitle', 'What will happen')}</p>
          {previewed}
        </div>
      ) : null}
      {!needsPreview ? (
        <ActionWhyFields
          kind={reasonKind}
          reason={reason}
          ticket={ticket}
          ticketOptional={ticketOptional}
          onReason={(v) => {
            setReason(v);
            setErrors(({ reason: _r, ...rest }) => rest);
          }}
          onTicket={(v) => {
            setTicket(v);
            setErrors(({ ticket: _t, ...rest }) => rest);
          }}
          errors={errors}
        />
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        {onCancel ? (
          <Button variant="outline" onPress={onCancel} isDisabled={busy}>
            {t('ops.form.cancel', 'Cancel')}
          </Button>
        ) : null}
        <Button
          key={needsPreview ? 'preview' : 'confirm'}
          type="submit"
          variant={needsPreview ? 'outline' : destructive ? 'destructive' : 'default'}
          isDisabled={busy}
        >
          {busy ? busyLabel : needsPreview ? previewLabel : confirmLabel}
        </Button>
      </div>
    </form>
  );
}
