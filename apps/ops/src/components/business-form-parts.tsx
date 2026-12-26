// Parts shared by the business forms (M17-07): a select with a visible label and its error, and the reason and ticket every
// business action asks for (PADR-102 point 6: a reason code and a ticket reference, never free text).

import { fieldErrorWord, reasonOptions } from '@ops/lib/business-words';
import { t } from '@ops/lib/t';
import { CircleAlert } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { FormField } from '@/components/patterns/form-pattern';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { FieldDescription } from '@/components/ui/label';
import { Select, SelectItem } from '@/components/ui/select';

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
  kind: 'create' | 'test' | 'invite';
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
