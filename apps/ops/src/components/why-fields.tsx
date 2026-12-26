// The reason and the ticket every People and Our team action asks for (PADR-102 point 7). The reason is a short code
// picked from a list (never free text); the ticket is a reference like OPS-1234.
import { reasonLabel } from '@ops/lib/people-words';
import { t } from '@ops/lib/t';
import { type Key, useId } from 'react';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { Select, SelectItem } from '@/components/ui/select';

export function LabeledSelect({
  label,
  value,
  options,
  onChange,
  isDisabled,
}: {
  label: string;
  value: string;
  options: readonly { id: string; label: string }[];
  onChange: (value: string) => void;
  isDisabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <span id={id} className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
        {label}
      </span>
      <Select
        aria-labelledby={id}
        selectedKey={value}
        isDisabled={isDisabled}
        onSelectionChange={(key: Key | null) => {
          if (key !== null) onChange(String(key));
        }}
      >
        {options.map((o) => (
          <SelectItem key={o.id} id={o.id}>
            {o.label}
          </SelectItem>
        ))}
      </Select>
    </div>
  );
}

export function ReasonField({
  reasons,
  value,
  onChange,
}: {
  reasons: readonly string[];
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <LabeledSelect
      label={t('ops.why.reason', 'Reason')}
      value={value}
      options={reasons.map((r) => ({ id: r, label: reasonLabel(r) }))}
      onChange={onChange}
    />
  );
}

export function TicketField({
  value,
  onChange,
  error,
  optional,
}: {
  value: string;
  onChange: (v: string) => void;
  error?: string;
  optional?: boolean;
}) {
  return (
    <FormField
      name="ticket"
      label={optional ? t('ops.why.ticketOptional', 'Ticket (optional)') : t('ops.why.ticket', 'Ticket')}
      description={t('ops.why.ticketHelp', 'The support ticket this is for, like OPS-1234.')}
      value={value}
      onChange={onChange}
      error={error}
      isRequired={!optional}
      validationBehavior="aria"
    >
      <Input dir="ltr" autoComplete="off" autoCapitalize="characters" spellCheck={false} />
    </FormField>
  );
}
