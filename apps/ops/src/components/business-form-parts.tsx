// Parts shared by the business forms (M17-07): a select with a visible label and its error, and the reason and ticket every
// business action asks for (PADR-102 point 6: a reason code and a ticket reference, never free text).

import { fieldErrorWord, reasonOptions } from '@ops/lib/business-words';
import { t } from '@ops/lib/t';
import { CircleAlert } from 'lucide-react';
import { type ReactNode, type RefObject, useEffect, useId } from 'react';
import { FormField } from '@/components/patterns/form-pattern';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { FieldDescription } from '@/components/ui/label';
import { Select, SelectItem } from '@/components/ui/select';

/** Focus goes to the error summary when a failure appears (keyboard and screen-reader users land on it). */
export function useFocusOnFailure(failure: string | null, summary: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    if (failure) summary.current?.focus();
  }, [failure, summary]);
}

/**
 * Focus goes to the first field with an error when a new set of field errors appears (after a submit). Fields are found by
 * their `data-field` wrapper inside `form`, in the order of the page.
 */
export function useFocusFirstError(
  errors: Record<string, string>,
  attempt: number,
  form: RefObject<HTMLElement | null>,
): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new submit moves focus, not each cleared field
  useEffect(() => {
    if (attempt === 0 || Object.keys(errors).length === 0) return;
    const wrappers = form.current?.querySelectorAll<HTMLElement>('[data-field]') ?? [];
    for (const w of wrappers) {
      if (!(w.dataset.field && w.dataset.field in errors)) continue;
      w.querySelector<HTMLElement>('input, textarea, button')?.focus();
      return;
    }
  }, [attempt]);
}

export function LabelledSelect({
  label,
  description,
  error,
  selectedKey,
  onChange,
  isRequired,
  children,
}: {
  label: string;
  description?: string;
  error?: string | undefined;
  selectedKey: string | null;
  onChange: (key: string) => void;
  isRequired?: boolean;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex w-full flex-col gap-1">
      <span id={`${id}-label`} className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
        {label}
      </span>
      {description ? <FieldDescription>{description}</FieldDescription> : null}
      <Select
        aria-labelledby={`${id}-label`}
        {...(error ? { 'aria-describedby': `${id}-error` } : {})}
        selectedKey={selectedKey}
        onSelectionChange={(k) => onChange(String(k))}
        isInvalid={Boolean(error)}
        isRequired={isRequired}
        validationBehavior="aria"
        placeholder={t('ops.form.choose', 'Choose')}
      >
        {children}
      </Select>
      {error ? (
        <span
          id={`${id}-error`}
          className="flex items-start gap-1 text-[length:var(--text-sm)] text-[color:var(--color-danger)]"
        >
          <Icon icon={CircleAlert} name="CircleAlert" className="mt-0.5 size-4 shrink-0" />
          {error}
        </span>
      ) : null}
    </div>
  );
}

export function WhyFields({
  kind,
  reason,
  ticket,
  onReason,
  onTicket,
  errors,
}: {
  kind: 'create' | 'test' | 'invite' | 'access';
  reason: string;
  ticket: string;
  onReason: (v: string) => void;
  onTicket: (v: string) => void;
  errors: Record<string, string>;
}) {
  const words = (field: string) =>
    errors[field] ? fieldErrorWord(field, errors[field] as string) : undefined;
  return (
    <>
      <div data-field="reason">
        <LabelledSelect
          label={t('ops.form.reason', 'Reason')}
          selectedKey={reason || null}
          onChange={onReason}
          error={words('reason')}
          isRequired
        >
          {reasonOptions(kind).map((o) => (
            <SelectItem key={o.code} id={o.code}>
              {o.label}
            </SelectItem>
          ))}
        </LabelledSelect>
      </div>
      <div data-field="ticket">
        <FormField
          name="ticket"
          label={t('ops.form.ticket', 'Ticket')}
          description={t('ops.form.ticket.help', 'The support ticket that asked for this, like OPS-1234.')}
          value={ticket}
          onChange={onTicket}
          error={words('ticket')}
          isRequired
          validationBehavior="aria"
        >
          <Input dir="ltr" autoComplete="off" spellCheck={false} />
        </FormField>
      </div>
    </>
  );
}
