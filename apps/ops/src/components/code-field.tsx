// One field for a 6-digit code (e-mailed or from the authenticator app): one input, digits keyboard, the browser's
// one-time-code autofill (password managers fill authenticator codes there too), left-to-right in both directions. The hint sits above the input, where autofill and phone
// keyboards do not cover it.
import type { Ref } from 'react';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';

export function CodeField({
  name,
  label,
  description,
  value,
  onChange,
  error,
  inputRef,
  autoFocus,
}: {
  name: string;
  label: string;
  description?: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  inputRef?: Ref<HTMLInputElement>;
  autoFocus?: boolean;
}) {
  return (
    <FormField
      name={name}
      label={label}
      description={description}
      value={value}
      onChange={(v) => onChange(v.replace(/\D/g, '').slice(0, 6))}
      error={error}
      isRequired
      validationBehavior="aria"
      autoFocus={autoFocus}
    >
      <Input
        ref={inputRef}
        dir="ltr"
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={6}
        spellCheck={false}
        className="font-mono tracking-[0.3em]"
      />
    </FormField>
  );
}

export const isSixDigits = (v: string) => /^[0-9]{6}$/.test(v);
