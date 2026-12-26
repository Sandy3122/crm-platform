// The reason and the ticket every People and Our team action asks for (PADR-102 point 7). The reason is a short code
// picked from a list (never free text, never chosen for the operator: the list starts empty); the ticket is a reference
// like OPS-1234.
import { reasonLabel } from '@ops/lib/people-words';
import { t } from '@ops/lib/t';
import type { Key, Ref } from 'react';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { Select, SelectItem } from '@/components/ui/select';

/**
 * A list with a real label, an optional help line in the same place as a text field's, a placeholder when nothing is
 * chosen and an error under it: the shared Select with its label and error props.
 */
export function LabeledSelect({
  label,
  value,
  options,
  onChange,
  isDisabled,
  placeholder,
  description,
  error,
  isRequired,
  triggerRef,
}: {
  label: string;
  value: string | null;
  options: readonly { id: string; label: string }[];
  onChange: (value: string) => void;
  isDisabled?: boolean;
  placeholder?: string;
  description?: string;
  error?: string | undefined;
  isRequired?: boolean;
  /** so a screen can move focus to the list when its error appears */
  triggerRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <Select
      label={label}
      {...(description ? { description } : {})}
      {...(error ? { errorMessage: error } : {})}
      {...(placeholder ? { placeholder } : {})}
      {...(triggerRef ? { triggerRef } : {})}
      selectedKey={value}
      isDisabled={isDisabled}
      isRequired={isRequired}
      validationBehavior="aria"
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
  );
}

/** The words when no reason was chosen. */
export const reasonMissing = () => t('ops.why.reasonMissing', 'Choose a reason.');

export function ReasonField({
  reasons,
  value,
  onChange,
  error,
  description,
  triggerRef,
}: {
  reasons: readonly string[];
  value: string | null;
  onChange: (v: string) => void;
  error?: string | undefined;
  description?: string;
  triggerRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <LabeledSelect
      label={t('ops.why.reason', 'Reason')}
      value={value}
      placeholder={t('ops.why.reasonPlaceholder', 'Choose a reason')}
      options={reasons.map((r) => ({ id: r, label: reasonLabel(r) }))}
      onChange={onChange}
      error={error}
      description={description}
      isRequired
      triggerRef={triggerRef}
    />
  );
}

export function TicketField({
  value,
  onChange,
  error,
  optional,
  inputRef,
}: {
  value: string;
  onChange: (v: string) => void;
  error?: string | undefined;
  optional?: boolean;
  inputRef?: Ref<HTMLInputElement>;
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
      <Input ref={inputRef} dir="ltr" autoComplete="off" autoCapitalize="characters" spellCheck={false} />
    </FormField>
  );
}
