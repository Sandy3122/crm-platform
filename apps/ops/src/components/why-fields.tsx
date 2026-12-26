// The reason and the ticket every People and Our team action asks for (PADR-102 point 7). The reason is a short code
// picked from a list (never free text, never chosen for the operator: the list starts empty); the ticket is a reference
// like OPS-1234.
import { reasonLabel } from '@ops/lib/people-words';
import { t } from '@ops/lib/t';
import { ChevronDown } from 'lucide-react';
import type { Key, Ref } from 'react';
import {
  Button as AriaButton,
  Select as AriaSelect,
  ListBox,
  Popover,
  SelectValue,
} from 'react-aria-components';
import { FormField } from '@/components/patterns/form-pattern';
import { FieldError } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { FieldDescription, Label } from '@/components/ui/label';
import { listBoxClass, popoverClass, SelectItem } from '@/components/ui/select';

/**
 * A list with a real label (a <label> wired to the list by React Aria), an optional help line in the same place as a
 * text field's, a placeholder when nothing is chosen and an error under it. The look is the shared Select's.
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
    <AriaSelect
      className="group flex w-full flex-col gap-1"
      selectedKey={value}
      isDisabled={isDisabled}
      isRequired={isRequired}
      isInvalid={Boolean(error)}
      validationBehavior="aria"
      placeholder={placeholder}
      onSelectionChange={(key: Key | null) => {
        if (key !== null) onChange(String(key));
      }}
    >
      <Label>{label}</Label>
      {description ? <FieldDescription>{description}</FieldDescription> : null}
      <AriaButton
        ref={triggerRef}
        className="flex h-[var(--row-height)] w-full items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] px-3 text-start text-[length:var(--text-base)] text-[color:var(--color-ink)] outline-none transition-colors duration-[var(--duration-fast)] data-[focused]:outline-2 data-[focused]:outline-offset-1 data-[focused]:outline-[color:var(--color-focus)] group-data-[invalid]:border-[color:var(--color-danger)] data-[disabled]:opacity-50"
      >
        <SelectValue className="truncate data-[placeholder]:text-[color:var(--color-muted)]" />
        <Icon
          icon={ChevronDown}
          name="ChevronDown"
          className="size-4 shrink-0 text-[color:var(--color-muted)]"
        />
      </AriaButton>
      <FieldError>{error}</FieldError>
      <Popover className={popoverClass}>
        <ListBox className={listBoxClass}>
          {options.map((o) => (
            <SelectItem key={o.id} id={o.id}>
              {o.label}
            </SelectItem>
          ))}
        </ListBox>
      </Popover>
    </AriaSelect>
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
