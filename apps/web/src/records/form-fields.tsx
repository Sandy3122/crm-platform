// Form controls that are not a text field but behave like one in a record form (M1-18c1): a labelled select whose
// server error sits under it. FormField (components/patterns/form-pattern.tsx) does this for text inputs; this does
// it for a select, through the same context (useFieldError), so every field shows its error in the same place.
import { CircleAlert } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import type { Key } from 'react-aria-components';
import { useFieldError } from '@/components/patterns/form-pattern';
import { Icon } from '@/components/ui/icon';
import { Select, SelectItem } from '@/components/ui/select';
import { t } from '@/records/t';

/** The error text under a control, in the style of the text fields' own error. */
export function FieldErrorText({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p
      id={id}
      className="flex items-start gap-1 text-[length:var(--text-sm)] text-[color:var(--color-danger)]"
    >
      <Icon icon={CircleAlert} name="CircleAlert" className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

export interface SelectOption {
  id: string;
  label: string;
}

/** Stands for "nothing chosen": a select cannot hold null, so the choice that clears the field has this key. */
export const NONE = '__none__';

/**
 * A select with a visible label above it, help text and the field's server error below. `value` is the chosen
 * option's id, or NONE. `name` is the API field name, which the server's errors are matched to.
 */
export function SelectField({
  name,
  label,
  description,
  value,
  options,
  onChange,
  isDisabled,
  isRequired,
  placeholder,
  error: localError,
}: {
  name: string;
  label: string;
  description?: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  isDisabled?: boolean;
  /** the form will not accept an empty choice: said to assistive technology (the trigger is a button, which has no `required` of its own) */
  isRequired?: boolean;
  placeholder?: string;
  /** a check the form itself made (nothing was sent): shown like the server's error and tied to the select */
  error?: string;
}) {
  const labelId = useId();
  const descriptionId = useId();
  const errorId = useId();
  const requiredId = useId();
  const { error: serverError, clear } = useFieldError(name);
  const error = localError ?? serverError;
  return (
    <div className="flex w-full flex-col gap-1">
      <span id={labelId} className="text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]">
        {label}
      </span>
      {description ? (
        <span id={descriptionId} className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
          {description}
        </span>
      ) : null}
      {isRequired ? (
        <span id={requiredId} className="sr-only">
          {t('form.required', 'Required')}
        </span>
      ) : null}
      <Select
        name={name}
        aria-labelledby={labelId}
        aria-describedby={
          [description ? descriptionId : '', isRequired ? requiredId : '', error ? errorId : '']
            .filter(Boolean)
            .join(' ') || undefined
        }
        selectedKey={value}
        isInvalid={Boolean(error)}
        isDisabled={isDisabled}
        placeholder={placeholder}
        onSelectionChange={(key: Key | null) => {
          if (key === null) return;
          clear();
          onChange(String(key));
        }}
      >
        {options.map((o) => (
          <SelectItem key={o.id} id={o.id}>
            {o.label}
          </SelectItem>
        ))}
      </Select>
      {error ? <FieldErrorText id={errorId}>{error}</FieldErrorText> : null}
    </div>
  );
}
